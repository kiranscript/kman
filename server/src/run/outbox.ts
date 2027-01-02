// Sends events from the gateway thread to the control thread. A request never waits for its event: emit only keeps it, and
// drops it, counted, when too many wait.
//
// Events go in batches, and only one is on its way at a time. A control thread that is busy so leaves them waiting here,
// where there is a bound, and not in its queue of messages, where there is none.
import type { Event } from "../events/event.ts";
import type { Logger } from "../token/log.ts";

export type Batch = {
  events: Event[];
  // What /metrics says of this end: how many events were dropped since kman started, and how many wait now.
  dropped: number;
  droppedPriority: number;
  waiting: number;
  last: boolean; // no more come, so what is unsaved is to be saved before the answer
};

export type OutboxOptions = {
  send: (batch: Batch) => Promise<void>; // resolves once the control thread has taken it
  log: Logger;
};

// How many ordinary and priority events wait at most: as many as Go's queue and the one of its store writer together.
// Canaries have dedicated headroom so a flood of disabled-key traffic cannot fill the priority lane and drop canary alerts.
const mostOrdinary = 40_960;
const mostPriority = 8192;
const mostCanary = 4096;

const waitMs = 50; // for others to go with
const enough = 50; // to go at once
const batchSize = 500; // which takes under a millisecond to send

export class Outbox {
  readonly #options: OutboxOptions;
  // The events in the order they came. Priority events are among them while there is no backlog, and past one they go
  // ahead of it, with canaries ahead of disabled-key events.
  #newest: Event[] = [];
  readonly #backlog: Event[][] = []; // full batches, oldest first
  readonly #canary: Event[] = [];
  readonly #urgent: Event[] = [];
  #ordinary = 0; // waiting
  #priority = 0; // non-canary priority waiting (disabled keys)
  #canaryCount = 0; // canary priority waiting
  #dropped = 0;
  #droppedPriority = 0;
  #sending: Promise<void> | undefined;
  #timer: NodeJS.Timeout | undefined;
  #next: NodeJS.Immediate | undefined;
  #finishing = false;

  constructor(options: OutboxOptions) {
    this.#options = options;
  }

  emit(event: Event): void {
    if (event.priority && event.canary) {
      if (this.#canaryCount === mostCanary) {
        this.#droppedPriority++;
        return;
      }
      this.#canaryCount++;
      this.#canary.push(event);
      this.#schedule();
      return;
    }
    if (event.priority) {
      if (this.#priority === mostPriority) {
        this.#droppedPriority++;
        return;
      }
      this.#priority++;
    } else {
      if (this.#ordinary === mostOrdinary) {
        this.#dropped++;
        return;
      }
      this.#ordinary++;
    }
    if (event.priority && this.#backlog.length > 0) this.#urgent.push(event);
    else if (this.#newest.push(event) === batchSize) {
      this.#backlog.push(this.#newest);
      this.#newest = [];
    }
    this.#schedule();
  }

  // Sends what waits: at once when it is much or can't wait, though after the answer that this turn of the event loop has
  // still to write.
  #schedule(): void {
    const waiting = this.#ordinary + this.#priority + this.#canaryCount;
    if (this.#sending || this.#next || this.#finishing || waiting === 0) return;
    if (this.#canaryCount > 0 || this.#priority > 0 || waiting >= enough) this.#next = setImmediate(() => void this.#send(false));
    else this.#timer ??= setTimeout(() => void this.#send(false), waitMs);
  }

  #take(): Event[] {
    if (this.#canary.length > 0) return this.#canary.splice(0, batchSize);
    if (this.#urgent.length > 0) return this.#urgent.splice(0, batchSize);
    const oldest = this.#backlog.shift();
    if (oldest) return oldest;
    const events = this.#newest;
    this.#newest = [];
    return events;
  }

  #send(last: boolean): Promise<void> {
    clearTimeout(this.#timer);
    clearImmediate(this.#next);
    this.#timer = this.#next = undefined;
    const events = this.#take();
    for (const { priority, canary } of events) {
      if (priority && canary) this.#canaryCount--;
      else if (priority) this.#priority--;
      else this.#ordinary--;
    }
    const batch = { events, dropped: this.#dropped, droppedPriority: this.#droppedPriority, waiting: this.#ordinary + this.#priority + this.#canaryCount, last };
    // It fails only when the control thread has died, which ends kman.
    const sending = this.#options.send(batch).catch(() => {}).then(() => {
      this.#sending = undefined;
      this.#schedule();
    });
    return (this.#sending = sending);
  }

  // Sends what is left, for a kman whose requests have all ended, and returns once it is saved.
  async finish(withinMs: number): Promise<void> {
    this.stop();
    const late = Promise.withResolvers<Error>();
    const timer = setTimeout(() => late.resolve(new Error(`the store did not answer in ${withinMs / 1000} s`)), withinMs);
    const err = await Promise.race([late.promise, this.#rest()]);
    clearTimeout(timer);
    if (err) this.#options.log.error("the last events could not be saved", { err });
  }

  async #rest(): Promise<undefined> {
    await this.#sending;
    while (this.#ordinary + this.#priority + this.#canaryCount > 0) await this.#send(false);
    await this.#send(true);
  }

  // Sends nothing more by itself.
  stop(): void {
    this.#finishing = true;
    clearTimeout(this.#timer);
    clearImmediate(this.#next);
  }
}
