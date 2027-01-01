// Saves events in batches, so that a request costs a fraction of a transaction.
import type { Logger } from "../token/log.ts";
import type { Event } from "./event.ts";

// An event waits for others at most this long. With what the gateway thread holds before it, that is within the 5 seconds
// that a crash may lose (SPEC §14).
const saveEveryMs = 4900;
const batchSize = 400;

// How many are kept while the store can't be written to. Past it the oldest are given up.
const mostWaiting = 10_000;

export class Writer {
  readonly #save: (events: readonly Event[]) => void;
  readonly #log: Logger;
  readonly #ticker: NodeJS.Timeout;
  #waiting: Event[] = [];
  #failing = false;
  written = 0; // events saved
  failures = 0; // saves that failed, each tried again with what has come since
  lost = 0; // events given up

  // save stores all of a batch, or throws and stores none.
  constructor(save: (events: readonly Event[]) => void, log: Logger, flushEveryMs = saveEveryMs) {
    this.#save = save;
    this.#log = log;
    this.#ticker = setInterval(() => this.#flush(), flushEveryMs);
  }

  add(events: readonly Event[]): void {
    for (const event of events) this.#waiting.push(event);
    const over = this.#waiting.length - mostWaiting;
    if (over > 0) {
      this.#waiting.splice(0, over);
      this.lost += over;
    }
    // A store that refuses is asked again by the ticker alone: it can take seconds to refuse, and this thread has more to do.
    if (this.#waiting.length >= batchSize && !this.#failing) this.#flush();
  }

  #flush(): void {
    const events = this.#waiting;
    if (events.length === 0) return;
    try {
      this.#save(events);
      this.#failing = false;
      this.written += events.length;
      this.#waiting = [];
    } catch (err) {
      this.#failing = true;
      this.failures++;
      this.#log.error("events could not be saved; they will be retried", { count: events.length, err: err as Error });
    }
  }

  stop(): void {
    clearInterval(this.#ticker);
  }

  // Drops unsaved pre-restore events once the underlying database is swapped.
  clearPending(): void {
    this.#waiting = [];
    this.#failing = false;
  }

  // Saves what is left, for a kman whose requests have all ended.
  finish(): void {
    this.stop();
    this.#flush();
    const left = this.#waiting.length;
    if (left === 0) return;
    this.#waiting = [];
    this.lost += left;
    this.#log.error("events could not be saved and are lost", { count: left });
  }
}
