import { z } from "zod";
import type { ContractEgressGuard } from "@repo/chat-engine/chat-tools";
import type { Lease, RunRow } from "../types";

// The contract of open-web browser sessions (WP4). Pure: constants, zod schemas and types only,
// shared by the address rules, prefetch and frozen copies, the offline VM passes, the session
// tools and verification. Nothing here performs I/O or reads the environment.
//
// Index conventions, used by every schema below:
// - An observation number counts a session's succeeded calls from 1.
// - A ref is "<observation>.<c|l|h><index>" (control, link, section), index from 1; an option ref
//   adds ".o<index>". Refs exist only for the model and the receipt; the VM never sees one.
// - `step` in VM output (`sessionResult`, misses, `stopped`) is the 0-based index into
//   `SessionInput.path`. The model-facing `step` (tool output, receipt `stopped`) is the 1-based
//   index among the call's new steps; the server converts.

const KiB = 1024;
const MiB = 1024 * KiB;

/** Every bound of WP4 §2.4-§2.8. VM and screenshot values equal Phase D's (`SANDBOX_SECONDS`,
 * `MAX_SCREENSHOT`); session-types stays import-free of them so it remains a pure contract. */
export const SESSION_LIMITS = {
  // Steps, documents and observations
  stepsPerCall: 4,
  stepsPerPath: 8,
  /** "Opened the page" plus 8 steps: the capture's `browser_steps` (1-9). */
  captureSteps: 9,
  documentsPerPath: 4,
  newDocumentsPerCall: 1,
  observationsPerSession: 64,
  namedPages: 8,
  // What the model sees (`sessionContext`)
  sessionsShown: 4,
  menusShown: 2,
  observationsShown: 8,
  // Server-side fetching (prefetch, fills)
  documentHops: 5,
  resourceHops: 3,
  bytes: {
    document: MiB,
    script: MiB,
    stylesheet: 512 * KiB,
    data: 512 * KiB,
    image: 256 * KiB,
    font: 256 * KiB,
  },
  resourcesPerDocument: 64,
  imagesPerDocument: 16,
  fontsPerDocument: 6,
  /** The document and its files together. */
  bytesPerDocument: 4 * MiB,
  fillResourcesPerCall: 16,
  fillBytesPerCall: 2 * MiB,
  staticResources: 40,
  probeMisses: 48,
  stepMisses: 32,
  fetchConcurrency: 6,
  fetchMs: 8_000,
  /** The pre-launch fetch: the document plus its static resources. */
  prefetchMs: 20_000,
  fillMs: 5_000,
  /** One call's bundle as JSON (binary bodies base64), and a run's frozen copies. */
  bundleBytes: 8 * MiB,
  runCopyBytes: 24 * MiB,
  // The VM and its passes
  vmSeconds: 45,
  abortMs: 52_000,
  probeMs: 9_000,
  sessionMs: 22_000,
  /** `probe-2` runs only with at least this much VM life left. */
  probeTwoLifeMs: 22_000,
  /** A step fill and `session-2` run only with at least this much VM life left. */
  stepFillLifeMs: 14_000,
  passMarginMs: 2_000,
  loadMs: 4_000,
  actionMs: 1_500,
  settleMs: 250,
  probeIdleMs: 500,
  probeMaxMs: 2_500,
  // In-page enumeration (`candidates()`) and the observation
  candidates: 400,
  controls: 60,
  links: 40,
  headings: 20,
  nameCharacters: 120,
  optionCharacters: 80,
  optionsPerSelect: 12,
  selectsWithOptions: 4,
  linkUrlCharacters: 512,
  titleCharacters: 240,
  textCharacters: 12_000,
  stateCharacters: 600,
  urlCharacters: 2_048,
  // Bytes read back from the VM and stored
  /** The session pass's read limit. */
  resultBytes: 196_608,
  /** The session pass writes at most this. Over it, the program drops out-of-viewport links, then
   * out-of-viewport headings, then out-of-viewport controls, and if the result still does not
   * fit it writes `{ error: "oversize" }` instead, so every output it writes is readable. A
   * printable-ASCII observation at every cap, everything in view, fits without trimming. */
  resultTrimBytes: 160 * KiB,
  /** The probe pass's read limit. It covers the largest `probeResult` (48 misses of 2,048
   * characters, each escaped to 2 bytes, as compact JSON), so the probe writes its misses
   * untrimmed. */
  probeBytes: 200 * KiB,
  screenshotBytes: 512 * KiB,
  receiptBytes: 96 * KiB,
  outputBytes: 16 * KiB,
  // The model-facing menu, receipt menu and labels
  menuCharacters: 12_000,
  menuControls: 40,
  menuLinks: 30,
  menuSections: 16,
  menuLinkText: 120,
  menuLinkUrl: 200,
  excerptCharacters: 600,
  summaryTitle: 120,
  labelName: 48,
} as const;

export const SESSION_TOOLS = ["browser_open", "browser_act"] as const;
export const BROWSER_TOOLS = ["browse_page", ...SESSION_TOOLS] as const;
export type SessionTool = (typeof SESSION_TOOLS)[number];
export type BrowserTool = (typeof BROWSER_TOOLS)[number];

export const CONTROL_ROLES = [
  "button",
  "tab",
  "radio",
  "checkbox",
  "switch",
  "option",
  "menuitemradio",
  "menuitemcheckbox",
  "combobox",
] as const;
export type ControlRole = (typeof CONTROL_ROLES)[number];

/** A control, link or section of one observation, such as `2.c3`. */
export const REF = /^[1-9]\d?\.[clh][1-9]\d?$/;
/** An option of a listed combobox, such as `2.c4.o1`. */
export const OPTION_REF = /^[1-9]\d?\.c[1-9]\d?\.o[1-9]\d?$/;

export const STEP_ACTIONS = ["click", "choose", "scroll", "follow"] as const;
export type StepAction = (typeof STEP_ACTIONS)[number];
/** A path also starts with the implicit `open`. */
export const PATH_KINDS = ["open", ...STEP_ACTIONS] as const;
export type PathKind = (typeof PATH_KINDS)[number];
export const SCROLL_DIRECTIONS = ["down", "up", "top"] as const;
/** The state a click left, which picks its label: Selected / Cleared, Turned on / off,
 * Expanded / Collapsed, Pressed. */
export const STEP_STATES = [
  "selected",
  "cleared",
  "on",
  "off",
  "expanded",
  "collapsed",
  "pressed",
] as const;
export type StepState = (typeof STEP_STATES)[number];

export const SESSION_PASSES = [
  "probe-1",
  "probe-2",
  "session-1",
  "session-2",
] as const;
export type SessionPass = (typeof SESSION_PASSES)[number];
export const SESSION_PASS = /^(?:probe|session)-[12]$/;

// ---------------------------------------------------------------------------------------------
// Model input. Flat on purpose: the server checks each step's combination of fields (`invalid`
// before any fetch or launch), and `browser_open` steps cannot use refs.

const urlText = z.string().trim().min(1).max(SESSION_LIMITS.urlCharacters);

export const stepInput = z.strictObject({
  action: z.enum(STEP_ACTIONS),
  ref: z.string().regex(REF).optional(),
  role: z.enum(CONTROL_ROLES).optional(),
  name: z.string().trim().min(1).max(SESSION_LIMITS.nameCharacters).optional(),
  /** An option ref, or an exact option label. */
  option: z
    .string()
    .trim()
    .min(1)
    .max(SESSION_LIMITS.nameCharacters)
    .optional(),
  direction: z.enum(SCROLL_DIRECTIONS).optional(),
  /** `follow` only; it must match a visible link on the page. */
  url: urlText.optional(),
});
export type Step = z.output<typeof stepInput>;

export const openInput = z.strictObject({
  url: urlText,
  steps: z.array(stepInput).max(SESSION_LIMITS.stepsPerCall).optional(),
});
export type OpenInput = z.output<typeof openInput>;

/** `composeBrowser` narrows `session` to the run's session IDs for the model
 * (`actInput.extend({ session: z.enum(ids) })`); the session ID is the `browser_open` action's ID. */
export const actInput = z.strictObject({
  session: z.uuid(),
  from: z
    .number()
    .int()
    .min(1)
    .max(SESSION_LIMITS.observationsPerSession)
    .optional(),
  steps: z.array(stepInput).min(1).max(SESSION_LIMITS.stepsPerCall),
});
export type ActInput = z.output<typeof actInput>;

// ---------------------------------------------------------------------------------------------
// Paths. A ref resolves on the server to a fingerprint; a model-supplied role + name is sent with
// `nth: null`, and the VM then requires exactly one match. `nth` is the 0-based index among the
// visible, allowed candidates with the same role and name (links: the same URL and text).

const nth = z
  .number()
  .int()
  .min(0)
  .max(SESSION_LIMITS.candidates - 1);
const name = z.string().max(SESSION_LIMITS.nameCharacters);

export const fingerprint = z.union([
  z.strictObject({
    role: z.enum([...CONTROL_ROLES, "heading"]),
    name,
    nth: nth.nullable(),
  }),
  /** A link. `text` is absent for a follow by URL, which matches the link by its address. */
  z.strictObject({
    url: urlText,
    text: name.optional(),
    nth: nth.nullable(),
  }),
]);
export type Fingerprint = z.output<typeof fingerprint>;

const observationNumber = z
  .number()
  .int()
  .min(1)
  .max(SESSION_LIMITS.observationsPerSession);

/** One step of a session path as the receipt records it. */
export const pathStep = z.strictObject({
  kind: z.enum(PATH_KINDS),
  /** The owner-facing label, such as `Selected “Monthly”` (§2.4). */
  label: z.string().min(1).max(400),
  /** `open:<url>`, `follow:<url>`, `click:<role>:<name>:<nth>:<state>`, `choose:<index>` or
   * `scroll:<direction|in-view>`. A replayed step must reproduce it exactly. */
  signature: z.string().min(1).max(2_100),
  /** The observation that introduced the step (its call's new observation). */
  observation: observationNumber,
  target: fingerprint.optional(),
  /** `choose`: the select's option index and its label. A new step may carry only one of them
   * (an option ref gives the index, a model label the label). */
  option: z
    .strictObject({
      index: z.number().int().min(0).max(9_999).optional(),
      label: name.min(1).optional(),
    })
    .refine((o) => o.index !== undefined || o.label !== undefined)
    .optional(),
  direction: z.enum(SCROLL_DIRECTIONS).optional(),
  /** `open` and `follow`: the frozen document's final URL, which the navigation must equal. */
  url: urlText.optional(),
  /** `open` and `follow`: the address asked for (the opened URL, or the link's URL) before
   * redirects. */
  requested: urlText.optional(),
  /** How many entries of each path document's resource list this segment may use, indexed like
   * the path's documents (open, then each follow). A replay is served only these. */
  resources: z
    .array(z.number().int().min(0).max(SESSION_LIMITS.resourcesPerDocument))
    .max(SESSION_LIMITS.documentsPerPath),
});
export type PathStep = z.output<typeof pathStep>;

/** A step handed to the VM: replayed steps are receipt steps (with signatures); new steps have no
 * label or signature yet, and no resource limits (new steps get the full lists). */
export const sessionStep = pathStep.extend({
  label: pathStep.shape.label.optional(),
  signature: pathStep.shape.signature.optional(),
  resources: pathStep.shape.resources.optional(),
});
export type SessionStep = z.output<typeof sessionStep>;

/** What a capture keeps: `Opened the page` to the last confirmed step; `url` only for open and
 * follow. Same shape as `SourceRef.browserSteps`. */
export type CaptureSteps = { label: string; url?: string }[];

/** The receipt path reduced to the capture's `browser_steps`, in order. */
export function captureSteps(path: readonly PathStep[]): CaptureSteps {
  return path.map(({ kind, label, url }) =>
    (kind === "open" || kind === "follow") && url ? { label, url } : { label },
  );
}

// ---------------------------------------------------------------------------------------------
// Frozen copies (`chat_browser_copies`, migration 043) and the bundle written to the VM.

export const RESOURCE_KINDS = [
  "script",
  "stylesheet",
  "data",
  "image",
  "font",
] as const;
export type ResourceKind = (typeof RESOURCE_KINDS)[number];
export const COPY_KINDS = ["document", ...RESOURCE_KINDS] as const;
export type CopyKind = (typeof COPY_KINDS)[number];

/** The normalized media types a copy is stored and served with (043's CHECK). */
export const COPY_MEDIA_TYPES = [
  "text/html",
  "text/javascript",
  "text/css",
  "application/json",
  "text/plain",
  "image/png",
  "image/jpeg",
  "image/gif",
  "image/webp",
  "image/avif",
  "image/svg+xml",
  "font/woff2",
  "font/woff",
  "font/ttf",
  "font/otf",
] as const;
export type CopyMediaType = (typeof COPY_MEDIA_TYPES)[number];

/** Chromium's resource types for requests the VM may have filled; fetch and xhr are `data`. */
export const MISS_TYPES = [
  "script",
  "stylesheet",
  "fetch",
  "xhr",
  "image",
  "font",
] as const;
export type MissType = (typeof MISS_TYPES)[number];
export const MISS_KINDS = {
  script: "script",
  stylesheet: "stylesheet",
  fetch: "data",
  xhr: "data",
  image: "image",
  font: "font",
} as const satisfies Record<MissType, ResourceKind>;

/** A file a run froze. `body` holds the bytes as served. */
export type FrozenResource = {
  url: string;
  kind: ResourceKind;
  mediaType: CopyMediaType;
  body: Buffer;
  /** SHA-256 hex of `body`, when read back from the store. */
  digest?: string;
};
/** A document a run froze, keyed by its final URL. */
export type FrozenDocument = {
  url: string;
  kind: "document";
  mediaType: "text/html";
  /** The decoded page, frozen as UTF-8. */
  body: Buffer;
  /** The URLs before `url`, first request first ([] without redirects; at most 5). The first is
   * the address asked for. */
  redirects: string[];
  /** The files the document uses, in the order they were attached (append-only, at most 64). */
  resources: string[];
  digest?: string;
  /** `fetched_at` in epoch milliseconds, when read back from the store. The entry document's
   * value fixes the session's clock (`SessionInput.time`). */
  fetchedAt?: number;
};
export type FrozenCopy = FrozenDocument | FrozenResource;

/** A path document as the VM gets it. */
export const sessionDocument = z.strictObject({
  url: urlText,
  html: z.string().min(1).max(SESSION_LIMITS.bytes.document),
  resources: z.array(urlText).max(SESSION_LIMITS.resourcesPerDocument),
});
export type SessionDocument = z.output<typeof sessionDocument>;

/** A file as the VM gets it: text bodies as UTF-8, other bodies base64. */
export const sessionResource = z.strictObject({
  url: urlText,
  kind: z.enum(RESOURCE_KINDS),
  type: z.enum(COPY_MEDIA_TYPES),
  encoding: z.enum(["utf8", "base64"]),
  body: z
    .string()
    .min(1)
    .max(Math.ceil(SESSION_LIMITS.bytes.script / 3) * 4),
});
export type SessionResource = z.output<typeof sessionResource>;

/** The bundle one call writes to its VM (`session.json`); fills arrive as new files. */
export const sessionInput = z.strictObject({
  v: z.literal(2),
  /** The fixed clock, epoch milliseconds: the entry document's `fetched_at`. */
  time: z.number().int().min(0),
  /** Seeds the page's `Math.random` (32-bit LCG); derived from the session ID. */
  seed: z.number().int().min(0).max(0xffff_ffff),
  /** The path's documents in order (open, then each follow). */
  documents: z
    .array(sessionDocument)
    .min(1)
    .max(SESSION_LIMITS.documentsPerPath),
  resources: z
    .array(sessionResource)
    .max(
      SESSION_LIMITS.documentsPerPath * SESSION_LIMITS.resourcesPerDocument +
        SESSION_LIMITS.fillResourcesPerCall,
    ),
  path: z.array(sessionStep).min(1).max(SESSION_LIMITS.captureSteps),
  /** How many leading path steps are replays of recorded steps. */
  replayed: z.number().int().min(0).max(SESSION_LIMITS.captureSteps),
  /** The new document a probe pass loads alone (one of `documents[].url`). */
  probe: urlText.optional(),
});
export type SessionInput = z.output<typeof sessionInput>;

// ---------------------------------------------------------------------------------------------
// VM output. The server parses it strictly; `validateSession` then checks it against the input.

/** What a pass can end with. A probe ends the call only on `login`, `challenge` or `leftPage`. */
export const VM_ERRORS = [
  "leftPage",
  "sent",
  "login",
  "challenge",
  "unchanged",
  "replay",
  "unstable",
  "oversize",
  "unavailable",
] as const;
export type VmError = (typeof VM_ERRORS)[number];

const pathIndex = z
  .number()
  .int()
  .min(0)
  .max(SESSION_LIMITS.captureSteps - 1);
/** A request or page address as Chromium serializes it (`request.url()`, `page.url()`): http(s),
 * printable ASCII with no space, since a non-ASCII host is punycode and other characters are
 * percent-encoded. JSON writes each character in at most 2 bytes (only `\` is escaped), which is
 * what bounds the VM's outputs by `probeBytes` and `resultTrimBytes`. */
const missUrl = z
  .string()
  .max(SESSION_LIMITS.urlCharacters)
  .regex(/^https?:\/\/[\x21-\x7e]+$/);
const vmFailure = z.strictObject({
  error: z.enum(VM_ERRORS),
  step: pathIndex.optional(),
  /** `leftPage`: the http(s) address the page tried to open. */
  target: missUrl.optional(),
});

/** `probe-1` / `probe-2`: the requests the new document made that the bundle could not serve, in
 * request order and once each, written as compact JSON. */
export const probeResult = z.union([
  z.strictObject({
    misses: z
      .array(z.strictObject({ url: missUrl, type: z.enum(MISS_TYPES) }))
      .max(SESSION_LIMITS.probeMisses),
  }),
  vmFailure,
]);
export type ProbeResult = z.output<typeof probeResult>;

const inView = z.boolean();
const observedControl = z.strictObject({
  role: z.enum(CONTROL_ROLES),
  name,
  nth,
  inView,
  selected: z.boolean().optional(),
  checked: z.boolean().optional(),
  expanded: z.boolean().optional(),
  /** A select's `selectedIndex` (-1 with none). */
  index: z.number().int().min(-1).max(9_999).optional(),
  options: z
    .array(
      z.strictObject({
        label: z.string().max(SESSION_LIMITS.optionCharacters),
        selected: z.boolean(),
      }),
    )
    .max(SESSION_LIMITS.optionsPerSelect)
    .optional(),
});
const observedLink = z.strictObject({
  text: name,
  url: z.string().min(1).max(SESSION_LIMITS.linkUrlCharacters),
  nth,
  inView,
});
const observedHeading = z.strictObject({
  name,
  level: z.number().int().min(1).max(3),
  nth,
  inView,
});

export const sessionResult = z.union([
  z.strictObject({
    /** One entry per executed path step, replayed steps first. */
    steps: z
      .array(
        z.strictObject({
          signature: pathStep.shape.signature,
          role: z.enum([...CONTROL_ROLES, "link", "heading"]).optional(),
          /** The page's own name for the target (link text for a follow). */
          name: name.optional(),
          state: z.enum(STEP_STATES).optional(),
          /** `choose`: the chosen option's label. */
          option: name.optional(),
          /** Non-GET requests the step tried, all aborted. */
          sends: z.number().int().min(0).max(1_000),
        }),
      )
      .min(1)
      .max(SESSION_LIMITS.captureSteps),
    final: z.strictObject({
      /** The last path document's URL. */
      url: missUrl,
      /** The address the page showed (same origin; pushState and fragments included). */
      location: missUrl,
      title: z.string().max(SESSION_LIMITS.titleCharacters),
      text: z.string().min(1).max(SESSION_LIMITS.textCharacters),
      billing: z.enum(["monthly", "annual"]).nullable(),
      /** At most 4 selects report their options. */
      controls: z
        .array(observedControl)
        .max(SESSION_LIMITS.controls)
        .refine(
          (controls) =>
            controls.filter((control) => control.options).length <=
            SESSION_LIMITS.selectsWithOptions,
        ),
      links: z.array(observedLink).max(SESSION_LIMITS.links),
      headings: z.array(observedHeading).max(SESSION_LIMITS.headings),
    }),
    /** Requests new steps made that the bundle could not serve. */
    misses: z
      .array(
        z.strictObject({
          url: missUrl,
          type: z.enum(MISS_TYPES),
          step: pathIndex,
        }),
      )
      .max(SESSION_LIMITS.stepMisses)
      .optional(),
    /** A new step whose target was not found: the observation is the state reached before it. */
    stopped: z
      .strictObject({ step: pathIndex, reason: z.literal("missing") })
      .optional(),
  }),
  vmFailure,
]);
export type SessionResult = z.output<typeof sessionResult>;

// ---------------------------------------------------------------------------------------------
// The `browser-v2` receipt (server-only, at most 96 KiB, zod-checked before it is returned).

const sha256 = z.string().regex(/^[a-f0-9]{64}$/);
const count = z.number().int().min(0).max(100_000);

export const browserReceipt = z.strictObject({
  kind: z.literal("browser-v2"),
  session: z.uuid(),
  observation: observationNumber,
  sourceId: z.uuid(),
  /** The final document URL (`source_url`). */
  url: urlText,
  /** The address the page showed (`browser_location`). */
  location: urlText,
  /** `browser_state`. */
  state: z.string().min(1).max(SESSION_LIMITS.stateCharacters),
  billing: z.enum(["monthly", "annual"]).nullable(),
  /** The session's fixed clock, epoch milliseconds. */
  time: z.number().int().min(0),
  path: z.array(pathStep).min(1).max(SESSION_LIMITS.captureSteps),
  documents: z
    .array(
      z.strictObject({
        url: urlText,
        requested: urlText,
        digest: sha256,
        hops: z.number().int().min(0).max(SESSION_LIMITS.documentHops),
        /** Entries of the document's resource list when this observation was saved. */
        resources: z
          .number()
          .int()
          .min(0)
          .max(SESSION_LIMITS.resourcesPerDocument),
      }),
    )
    .min(1)
    .max(SESSION_LIMITS.documentsPerPath),
  /** Fingerprints of the offered refs only, trimmed links first to fit. */
  menu: z.strictObject({
    controls: z
      .array(
        z.strictObject({
          ref: z.string().regex(REF),
          role: z.enum(CONTROL_ROLES),
          name,
          nth,
          options: z
            .array(
              z.strictObject({
                ref: z.string().regex(OPTION_REF),
                label: z.string().max(SESSION_LIMITS.optionCharacters),
                index: z.number().int().min(0).max(9_999),
              }),
            )
            .max(SESSION_LIMITS.optionsPerSelect)
            .optional(),
        }),
      )
      .max(SESSION_LIMITS.menuControls),
    links: z
      .array(
        z.strictObject({
          ref: z.string().regex(REF),
          url: z.string().min(1).max(SESSION_LIMITS.linkUrlCharacters),
          text: name,
          nth,
        }),
      )
      .max(SESSION_LIMITS.menuLinks),
    sections: z
      .array(z.strictObject({ ref: z.string().regex(REF), name, nth }))
      .max(SESSION_LIMITS.menuSections),
  }),
  /** SHA-256 of the screenshot, computed by the app. */
  screenshotDigest: sha256,
  fetched: z.strictObject({
    /** Documents this call requested (0 or 1). */
    documents: count,
    resources: count,
    bytes: z
      .number()
      .int()
      .min(0)
      .max(SESSION_LIMITS.bundleBytes * 4),
    /** Files that probe and step fills added. */
    fills: count,
    skipped: count,
  }),
  /** Non-GET requests each path step tried, aligned with `path`. */
  sends: z.array(count).max(SESSION_LIMITS.captureSteps),
  /** The 1-based index among the call's new steps whose target was not found. */
  stopped: z
    .strictObject({
      step: z.number().int().min(1).max(SESSION_LIMITS.stepsPerCall),
      reason: z.literal("missing"),
    })
    .optional(),
});
export type BrowserReceipt = z.output<typeof browserReceipt>;

// ---------------------------------------------------------------------------------------------
// Refusals and the cross-module seams.

export const UNAVAILABLE_REASONS = [
  "login",
  "forbidden",
  "challenge",
  "notPublic",
  "privateText",
  "unsupported",
  "redirects",
  "large",
  "unavailable",
] as const;
export type UnavailableReason = (typeof UNAVAILABLE_REASONS)[number];

/** A page, file or copy the session cannot use. The message never names the address, so it is
 * safe in a workflow error; the reason maps to a `messages` key of the same name. */
export class SessionUnavailable extends Error {
  constructor(readonly reason: UnavailableReason) {
    super("Browser session unavailable");
    this.name = "SessionUnavailable";
  }
}

/** The egress guard's check, as `read_url` applies it. */
export type AddressGuard = Pick<ContractEgressGuard, "check">;

/** One VM, whether a real Sandbox or a local directory in tests. Paths are relative to the
 * program's directory; `write` only adds new files. */
export type SessionFile = { path: string; content: Buffer };
export type SessionMachine = {
  write(files: readonly SessionFile[]): Promise<void>;
  /** Runs one pass of the session program under `SESSION_LAUNCH`. */
  run(pass: SessionPass, timeoutMs: number): Promise<{ exitCode: number }>;
  /** At most `limit` bytes, else it throws; undefined when the file does not exist. */
  read(path: string, limit: number): Promise<Buffer | undefined>;
};

/** A request to fill: a static discovery, a probe miss or a step miss. */
export type ResourceRequest = { url: string; type: MissType };
/** `step`: the 0-based path index of the step that made the request (step misses only). */
export type SessionMiss = ResourceRequest & { step?: number };

/** Supplied by the session tool to the pass schedule. `fill` fetches the fillable misses under
 * the call's budgets (guard-checked addresses), freezes and attaches them to `document`'s list,
 * and resolves with what the VM may now serve (possibly fewer, never other files). */
export type SessionHooks = {
  fill(
    document: string,
    misses: readonly SessionMiss[],
    stage: "probe" | "step",
  ): Promise<SessionResource[]>;
};

/** `runSession`'s outcome. `result` is the last pass's parsed output and `screenshot` its image;
 * `validateSession(result, input, screenshot)` decides whether they are evidence. */
export type SessionRun = {
  result: SessionResult | null;
  screenshot?: Buffer;
  removed: boolean;
  seconds: number;
};

/** What a fetch may still use: remaining counts and bytes, and an absolute deadline (epoch ms). */
export type FetchBudget = {
  resources: number;
  images: number;
  fonts: number;
  bytes: number;
  until: number;
};
export type FetchedResources = { resources: FrozenResource[]; skipped: number };
/** Copies to append to a document's resource list (existing entries are kept, order preserved). */
export type CopyAttachment = { document: string; resources: string[] };

// Signatures the modules implement, so they can be built in parallel:
// prefetch.ts
export type FetchDocument = (
  url: URL,
  guard: AddressGuard,
  signal: AbortSignal,
) => Promise<FrozenDocument>;
export type DiscoverResources = (
  html: string,
  documentUrl: string,
) => ResourceRequest[];
export type FetchResources = (
  requests: readonly ResourceRequest[],
  guard: AddressGuard,
  budget: FetchBudget,
  signal: AbortSignal,
) => Promise<FetchedResources>;
// copies.ts
export type CopiesFor = (
  run: Pick<RunRow, "userId" | "threadId" | "id">,
  documentUrls: readonly string[],
) => Promise<{ documents: FrozenDocument[]; resources: FrozenResource[] }>;
export type FreezeCopies = (
  lease: Lease,
  copies: readonly FrozenCopy[],
  attach: readonly CopyAttachment[],
  signal: AbortSignal,
) => Promise<CopyAttachment[]>;
/** Resolves with the sandbox name; throws `DailySandboxLimit` when the daily cap refuses. */
export type ReserveSessionLaunch = (
  lease: Lease,
  message: string,
  signal: AbortSignal,
) => Promise<string>;
// session-sandbox.ts
export type RunSession = (
  name: string,
  input: SessionInput,
  hooks: SessionHooks,
  abort: AbortSignal,
) => Promise<SessionRun>;
