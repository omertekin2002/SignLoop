import type { TurnEventBody } from "@/lib/chat-turn-events";
import { EVENT_FLUSH_MS } from "./limits";

// The host's side of a turn's event log: joins small text pieces, writes in batches, and tells the
// request's reader how far the log has got.

/** Under the table's 65,536-byte limit, with room for the envelope jsonb prints. */
const MAX_EVENT_BYTES = 60_000;

/** jsonb refuses NUL and half surrogate pairs, which a provider can stream. */
export function storableJson<T>(value: T): T {
  if (typeof value === "string")
    return value
      .replaceAll("\0", "")
      .replace(/\p{Surrogate}/gu, "\ufffd") as T;
  if (Array.isArray(value)) return value.map(storableJson) as T;
  if (value && typeof value === "object")
    return Object.fromEntries(
      Object.entries(value)
        .filter(([, item]) => item !== undefined)
        .map(([key, item]) => [key, storableJson(item)]),
    ) as T;
  return value;
}

const bytes = (value: unknown) => Buffer.byteLength(JSON.stringify(value));

/** The event as rows that fit: long text becomes several deltas. */
export function fitEvents(event: TurnEventBody): TurnEventBody[] {
  if (bytes(event) <= MAX_EVENT_BYTES) return [event];
  if (event.type !== "delta" || event.text.length < 2)
    throw new Error(`A ${event.type} event is too large to save`);
  let half = event.text.length >> 1;
  if (/[\ud800-\udbff]/.test(event.text[half - 1]!)) half += 1;
  return [
    ...fitEvents({ ...event, text: event.text.slice(0, half) }),
    ...fitEvents({ ...event, text: event.text.slice(half) }),
  ];
}

export class EventWriter {
  private pending: TurnEventBody[] = [];
  private timer: ReturnType<typeof setTimeout> | undefined;
  /** Writes happen one at a time, so sequence numbers follow the order events were pushed. */
  private tail: Promise<unknown> = Promise.resolve();

  constructor(
    private readonly deps: {
      append: (events: TurnEventBody[]) => Promise<number>;
      /** Everything pushed before this is saved, up to this sequence number. */
      onSynced: (seq: number) => void;
      /** A failed write leaves the log behind what was shown, so the step cannot continue. */
      onError: (error: unknown) => void;
      flushMs?: number;
    },
  ) {}

  private held = false;

  /** Write nothing on its own until the next commit, which then saves everything pushed before it. */
  hold() {
    this.held = true;
  }

  push(event: TurnEventBody) {
    const last = this.pending.at(-1);
    if (
      event.type === "delta" &&
      last?.type === "delta" &&
      last.step === event.step
    )
      this.pending[this.pending.length - 1] = {
        ...last,
        text: last.text + event.text,
      };
    else this.pending.push(event);
    if (this.held) return;
    if (event.type !== "delta") void this.flush().catch(this.deps.onError);
    else
      this.timer ??= setTimeout(
        () => void this.flush().catch(this.deps.onError),
        this.deps.flushMs ?? EVENT_FLUSH_MS,
      );
  }

  private take(): TurnEventBody[] {
    this.held = false;
    clearTimeout(this.timer);
    this.timer = undefined;
    const events = this.pending.flatMap((event) =>
      fitEvents(storableJson(event)),
    );
    this.pending = [];
    return events;
  }

  flush(): Promise<void> {
    return this.enqueue(async () => {
      // A held step belongs to the commit that follows, even if this flush was queued before it.
      if (this.held) return null;
      const events = this.take();
      return events.length ? this.deps.append(events) : null;
    });
  }

  /** Give everything not yet written to `write`, which saves it with something else. */
  commit(write: (events: TurnEventBody[]) => Promise<number>): Promise<void> {
    return this.enqueue(() => write(this.take()));
  }

  private enqueue(write: () => Promise<number | null>): Promise<void> {
    const run = this.tail.then(async () => {
      const seq = await write();
      if (seq !== null) this.deps.onSynced(seq);
    });
    this.tail = run.catch(() => {});
    return run;
  }

  /** Drop what was not written, for a step that is given up. */
  async discard() {
    await this.tail;
    this.take();
  }
}
