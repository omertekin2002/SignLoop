import type { TaskUsage } from "../budget";
import type { TaskProviders } from "../model";

// Research specialists keep every record in the delegate_research action: its receipt_json is the
// ResearchReceipt below and its result_json the ResearchReport. Neither is exported with the
// account; the snapshot reads only `receipt.owner`.

/** Why a product is still open. The gap check sets the first four, the planner the last three. */
export type ResearchGap =
  | "unreadable"
  | "temporarily-unavailable"
  | "no-monthly-price"
  | "trial-unstated"
  | "out-of-budget"
  | "out-of-time"
  | "researcher-unavailable";

/** `retrying`: a page a wave can still send for the product, its listed page or one of its
 * researcher's pending follow-ups, waits for a scheduled retry, so no decision is about it. */
export type ItemStatus =
  "found" | "conflict" | "accepted-gap" | "gap" | "retrying";

/** What every product of a price comparison needs, from the owner's request. */
export type ResearchFacets = {
  price: true;
  /** Only products with a confirmed free trial may be recommended, so trial terms are needed. */
  trial: boolean;
  seats: number;
  billing: "monthly" | "annual";
  unknownAllowed: boolean;
};

export type ResearchItem = {
  /** The owner's name for the product, when the request gives one. */
  name: string | null;
  /** The listed address, as a read records it (`publicUrl(...).href`). */
  url: string;
  status?: ItemStatus;
  gap?: ResearchGap;
  /** The capture the parent sees in full next: the newest page that answers the product. */
  primary?: string;
  /** Other readable captures the parent must see in full to resolve the product: the pages that
   * disagree in a conflict, or the newest page of an open gap, and, when only products with a
   * free trial qualify, the newest page that states trial terms if it is not the primary (NX5).
   * At most three. */
  also?: string[];
  /** Its researcher was asked about it and proposed no page (A28), so it is not asked about it
   * again in this delegation and is never reported out of budget for want of a decision. */
  declined?: true;
};

export type ResearchChild = {
  /** At most two per run; a later delegation reuses them. */
  id: string;
  ordinal: 1 | 2;
  /** Site keys (`hostOf`) of its items. Scopes are one-way and disjoint between the children. */
  sites: string[];
  items: ResearchItem[];
  /** Per-run cap, fixed at the first delegation. Every dimension is present. */
  share: Partial<TaskUsage>;
  /** Settled actuals plus the reservations of lost stages. */
  spent: Partial<TaskUsage>;
  /** Decisions made or lost. A lost decision is never issued again. */
  rounds: number;
  /**
   * Follow-up addresses from its latest decision (at most 4) that still need a read. A wave keeps
   * an address it will retry and drops one that is final; planning drops one that was read or
   * whose product no longer needs it. The child decides again only with room for a new follow-up.
   * A later delegation starts with the ones still waiting for a scheduled retry (W4 CS-1).
   */
  pending: string[];
  /** A provider failure ends this child's decisions; its open gaps become researcher-unavailable. */
  failed?: true;
  /**
   * Its latest decision proposed no read, so the products it was asked about are declined. It
   * decides again, even within the round, only about a product that opened since, such as one
   * that waited for a retry then (A30).
   */
  done?: true;
  /** The round of its latest decision, made or lost. It decides at most once per round. */
  decidedRound?: number;
};

export type ResearchOwner = {
  label: "Researcher 1" | "Researcher 2";
  status: "working" | "reported";
  products: number;
  pagesRead: number;
  /** Owner-listed hosts whose page could not be read: at most 5, each at most 80 characters. */
  unreadable: string[];
};

/** A delegation's receipt_json: at most RECEIPT_MAX_BYTES as it grows (`receiptCeiling`). */
export type ResearchReceipt = {
  kind: "research-v1";
  /**
   * The delegate_research action this receipt belongs to. A failed page that another action
   * captured (the parent, or an earlier delegation) is final for this delegation unless the
   * receipt stores a retry time for it (AX4); a later delegation carries a time only while the
   * capture it followed is still its page's latest (`initialReceipt`). Planning a receipt without
   * it treats every capture as the delegation's own.
   */
  actionId?: string;
  goalVersion: number;
  facets: ResearchFacets;
  requirementIds: string[];
  /** Run `remainingMs` below which no stage starts: the delivery reserve plus parent integration. */
  floorMs: number;
  /** This delegation's deadline on the run clock. */
  stopAtRemainingMs: number;
  /** Lease generation of the last saved stage. */
  savedGeneration: number;
  /** Written by the stage-start commit; a later wake that finds it charges the lost stage. */
  inflight?: {
    generation: number;
    stage: "wave" | "decide" | "report";
    child?: 1 | 2;
    reservations: { 1?: Partial<TaskUsage>; 2?: Partial<TaskUsage> };
  };
  /** Address → DB due time of its scheduled retry. A stage that reads an address replaces or
   * removes its entry; the stage-start commit always writes at least {}. A later delegation
   * carries only the times of pages it can send: its listed pages and the follow-ups it keeps. */
  retryAt: Record<string, string>;
  /** Address → its sends in this delegation, counted at each wave's start, so cut-off reads
   * and lost stages count too. An address is sent at most three times. */
  sends: Record<string, number>;
  /** Addresses whose retry wait would have ended past the delegation's deadline: final, and
   * their product's gap is out-of-time once nothing else can close it. Each delegation measures
   * this against its own deadline, so it starts with none (W4 CS-1). */
  late: string[];
  /** Follow-up waves read so far. A researcher decides at most once per round. */
  round: number;
  /**
   * A decision of the current round added follow-ups (NX2). The round ends once none of the
   * researchers' pending follow-ups is still unsent while its share can pay for it: a wave sent
   * them, or the gap check dropped them. So a round whose follow-ups were dropped before any wave
   * sent them still ends, and its researchers decide again. A round held open by a follow-up no
   * wave can send, for want of time or of room in the run, never ends: the report then gives a
   * researcher waiting to decide in the next round that reason (F5-R2).
   */
  roundOpen?: true;
  children: [ResearchChild, ResearchChild];
  /** The only part the snapshot reads. */
  owner: ResearchOwner[];
};

/** A product's code in the report: its status, or why it is still open. */
export type ReportStatus =
  | "found"
  | "conflict"
  | "accepted"
  | "unreadable"
  | "temporary"
  | "no-price"
  | "trial-unstated"
  | "budget"
  | "time"
  | "stopped";

export type ReportProduct = {
  /** The owner's name, or the listed host, clipped. */
  name: string;
  status: ReportStatus;
  /** Numbers of readable captures, as the parent's evidence numbers them. The primary is first. */
  sources?: number[];
  /** Pages of a product with nothing readable, as "status host" (or the status alone). */
  failed?: string[];
};

/** The delegation's result: data only, within REPORT_MAX_CHARS as replay measures it. */
export type ResearchReport = {
  researchers: {
    label: "Researcher 1" | "Researcher 2";
    products: ReportProduct[];
    /** Trailing products left out to fit the report. */
    more?: number;
  }[];
};

export type SpecialistOptions = {
  providers?: TaskProviders;
  checkpoint?: (point: "group-saved" | "stage-saved") => Promise<void>;
  endsAt?: number;
  width?: number;
};
