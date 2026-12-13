/** What `SeenMessages.tryBegin` decided about a message id. */
export type BeginResult = "started" | "in_flight" | "seen" | "full";

export interface SeenMessagesOptions {
  /** How long a finished id is remembered, in milliseconds. */
  retentionMs: number;
  /** The most ids held at once, finished and in flight. Defaults to 100000. */
  maxEntries?: number;
  /** The clock, in milliseconds. Defaults to `Date.now`. Inject one in tests. */
  now?: () => number;
}

/**
 * Which message ids this service has handled or is handling. A message is delivered at least once,
 * so the same id can arrive twice, and two copies can arrive at the same moment. Mirrors
 * `SeenMessages` in the `barakocms-service` template.
 *
 * Finished ids are remembered for `retentionMs`, and at most `maxEntries` ids are held. At the cap
 * the oldest finished id is forgotten early, which is the same as a restart forgetting it. An id
 * being handled is kept apart from a finished one: a copy that arrives while the first is running
 * must not be answered as done, because the first can still fail.
 *
 * The store is in memory. A restart forgets every id, and a second instance does not share it.
 */
export class SeenMessages {
  private readonly retentionMs: number;
  private readonly maxEntries: number;
  private readonly clock: () => number;
  /** Every id held. null while it is being handled, the expiry time once finished. */
  private readonly ids = new Map<string, number | null>();
  /** Finished ids in order of expiry, earliest first. Map order is insertion order, so expiry reads
   *  from the front. */
  private readonly finished = new Map<string, number>();
  /** The expiry of the last id in `finished`. Only read while `finished` is not empty. */
  private tail = -Infinity;

  constructor(options: SeenMessagesOptions) {
    const { retentionMs, maxEntries = 100_000, now = Date.now } = options;
    if (!Number.isFinite(retentionMs) || retentionMs < 0) throw new RangeError("retentionMs must be zero or more.");
    if (!Number.isInteger(maxEntries) || maxEntries < 1) throw new RangeError("maxEntries must be a whole number, one or more.");
    this.retentionMs = retentionMs;
    this.maxEntries = maxEntries;
    this.clock = now;
  }

  /** Ids held now, finished and in flight. */
  get count(): number {
    return this.ids.size;
  }

  tryBegin(id: string): BeginResult {
    this.expireFinished();

    if (this.ids.has(id)) return this.ids.get(id) === null ? "in_flight" : "seen";
    if (this.ids.size >= this.maxEntries && !this.forgetOldestFinished()) return "full";

    this.ids.set(id, null);
    return "started";
  }

  /** The handler finished. The id stays, so a later delivery of it is dropped. */
  complete(id: string): void {
    if (this.ids.get(id) !== null) return; // unknown, or finished already
    const expires = this.clock() + this.retentionMs;
    this.ids.set(id, expires);
    if (this.finished.size > 0 && expires < this.tail) {
      // The clock went back, so this id expires before one that finished earlier. Queue by expiry,
      // not by the order of completion, or the earlier one would hide this one's expiry.
      const queue = [...this.finished, [id, expires] as [string, number]].sort((a, b) => a[1] - b[1]);
      this.finished.clear();
      for (const [key, until] of queue) this.finished.set(key, until);
    } else {
      this.finished.set(id, expires);
      this.tail = expires;
    }
  }

  /** The handler failed. The id goes, so the delivery barakoCMS retries is handled again. */
  abandon(id: string): void {
    // Only an id still in flight: a finished id is in the queue and leaves through it.
    if (this.ids.get(id) === null) this.ids.delete(id);
  }

  private expireFinished(): void {
    const now = this.clock();
    for (const [id, until] of this.finished) {
      if (until > now) break;
      this.finished.delete(id);
      this.ids.delete(id);
    }
  }

  private forgetOldestFinished(): boolean {
    const oldest = this.finished.keys().next();
    if (oldest.done) return false;
    this.finished.delete(oldest.value);
    this.ids.delete(oldest.value);
    return true;
  }
}
