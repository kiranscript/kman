// Hands the events that the gateway thread sends on to whatever listens on the control thread, and counts what a listener
// that is behind loses. One slow listener never holds up another.
import type { Logger } from "../token/log.ts";
import type { Event } from "./event.ts";

export type SubscriptionOptions = {
  most: number; // how many events wait for a reader that is behind. Those past it are dropped, and counted
  match?: (event: Event) => boolean; // the events it wants. Another is not kept, nor counted as dropped
  ready: () => void; // called when events come to one that had none
};

// The events that wait for one reader, which takes them when it can.
export class Subscription {
  readonly #options: SubscriptionOptions;
  readonly #lost: () => void;
  #waiting: Event[] = [];
  #dropped = 0;

  constructor(options: SubscriptionOptions, lost: () => void) {
    this.#options = options;
    this.#lost = lost;
  }

  // How many events it lost of those it wants.
  get dropped(): number {
    return this.#dropped;
  }

  add(events: readonly Event[]): void {
    const { most, match, ready } = this.#options;
    const had = this.#waiting.length;
    for (const event of events) {
      if (match && !match(event)) continue;
      if (this.#waiting.length < most) this.#waiting.push(event);
      else {
        this.#dropped++;
        this.#lost();
      }
    }
    if (had === 0 && this.#waiting.length > 0) ready();
  }

  // The oldest events that wait, at most this many.
  take(most: number): Event[] {
    return this.#waiting.splice(0, most);
  }
}

export class Bus {
  readonly #log: Logger;
  readonly #listeners: [name: string, take: (events: readonly Event[]) => void][] = [];
  readonly #dropped = new Map<string, number>(); // by name, also of those that have left
  readonly #subscriptions = new Set<Subscription>();

  constructor(log: Logger) {
    this.#log = log;
  }

  // Calls take with every batch, for as long as kman runs. It is done when it returns, so it loses nothing.
  listen(name: string, take: (events: readonly Event[]) => void): void {
    this.#dropped.set(name, 0);
    this.#listeners.push([name, take]);
  }

  subscribe(name: string, options: SubscriptionOptions): Subscription {
    this.#dropped.set(name, this.#dropped.get(name) ?? 0);
    const subscription = new Subscription(options, () => this.#dropped.set(name, this.#dropped.get(name)! + 1));
    this.#subscriptions.add(subscription);
    return subscription;
  }

  unsubscribe(subscription: Subscription): void {
    this.#subscriptions.delete(subscription);
  }

  emit(events: readonly Event[]): void {
    for (const [name, take] of this.#listeners) {
      try {
        take(events);
      } catch (err) {
        this.#log.error("a listener of events failed", { listener: name, err: err as Error });
      }
    }
    for (const subscription of this.#subscriptions) subscription.add(events);
  }

  // How many events each listener lost because it was behind.
  get dropped(): ReadonlyMap<string, number> {
    return this.#dropped;
  }
}
