// Holds keys to their requests a minute, and throttles the addresses that present invalid keys. Its memory is bounded
// however many keys and addresses a flood makes up: a table that grew with them would be a way to exhaust the server.
import { plain, type Address } from "../token/address.ts";

export const defaultMaxKeys = 10_000;
export const defaultMaxAddresses = 10_000;
export const defaultInvalidPerMinute = 30;

// How far back a limit's count looks.
const minute = 60_000;

export type Options = {
  // The time in milliseconds, from any start. One that never steps back, such as performance.now, is best: at a step back
  // the counts start again.
  now: () => number;
  // How many keys and addresses are remembered. Past that, the least recently used is forgotten.
  maxKeys?: number;
  maxAddresses?: number;
  invalidPerMinute?: number; // the invalid keys an address may present in a minute before it is throttled
};

export class Limiter {
  readonly #now: () => number;
  readonly #invalid: number;
  readonly #keys: Windows;
  readonly #addresses: Windows;

  constructor({ now, maxKeys = defaultMaxKeys, maxAddresses = defaultMaxAddresses, invalidPerMinute = defaultInvalidPerMinute }: Options) {
    this.#now = now;
    this.#invalid = invalidPerMinute;
    this.#keys = new Windows(maxKeys);
    this.#addresses = new Windows(maxAddresses);
  }

  // Counts a request of the key against its limit of rpm requests a minute. The caller reads that from the key's policy on
  // every request, so an edit takes effect at once. A refused request isn't counted, and is told how many milliseconds it
  // is until the key is likely to be under its limit again. An rpm of 0 is no limit, and nothing is kept for it.
  allow(key: string, rpm: number): { allowed: true } | { allowed: false; retryAfter: number } {
    if (rpm <= 0) return { allowed: true };
    const now = this.#now();
    const window = this.#keys.use(key, now);
    if (count(window, now) + 1 <= rpm) {
      window.current++;
      return { allowed: true };
    }
    // By the end of this window the one before weighs nothing, and this one is the whole count. That is a bound, not a
    // promise.
    return { allowed: false, retryAfter: Math.max(window.start + minute - now, 1000) };
  }

  // Whether an address may present keys: not once it has presented too many invalid ones in the last minute. It is asked
  // before a key is even parsed, and changes nothing. A throttled address is refused whether or not its key is good, so
  // guessing can't go on at the speed of the server.
  mayPresentKeys(address: Address): boolean {
    if (this.#addresses.size === 0) return true; // the usual case
    const window = this.#addresses.peek(counted(address));
    if (!window) return true;
    const now = this.#now();
    return count(rolled(window, now), now) < this.#invalid;
  }

  // Notes that an address presented an invalid key.
  recordInvalid(address: Address): void {
    this.#addresses.use(counted(address), this.#now()).current++;
  }

  // How many keys and addresses are remembered now.
  get tracked(): { keys: number; addresses: number } {
    return { keys: this.#keys.size, addresses: this.#addresses.size };
  }
}

// What an address is counted as. An IPv6 network of 64 bits is one subscriber's, who holds 2^64 addresses: counting each
// would make the throttle free to get round, and the table free to flood.
function counted(address: Address): string {
  const bytes = plain(address);
  return Buffer.from(bytes.subarray(0, bytes.length === 4 ? 4 : 8)).toString("latin1");
}

// A sliding count: the requests of the current minute and of the one before, which weighs by how much of it is still
// within the last minute. It takes two numbers however many requests there are.
type Window = { start: number; current: number; previous: number };

function rolled(window: Window, now: number): Window {
  const elapsed = now - window.start;
  if (elapsed >= 0 && elapsed < minute) return window;
  // The clock stepped back, or neither minute is within the last one.
  if (elapsed < 0 || elapsed >= 2 * minute) return { start: now, current: 0, previous: 0 };
  return { start: window.start + minute, current: 0, previous: window.current };
}

const count = (window: Window, now: number) => window.previous * (1 - (now - window.start) / minute) + window.current;

// The windows of the most recently used names.
class Windows {
  readonly #max: number;
  readonly #windows = new Map<string, Window>(); // the least recently used first
  // Goes through the names as they get old. One that is used again is taken out and put in at the end, so all that this has
  // passed is gone, and what comes next is the oldest. Looking for that from the start each time would pass over every hole
  // left by those before it.
  readonly #oldest = this.#windows.keys();

  constructor(max: number) {
    this.#max = max;
  }

  get size(): number {
    return this.#windows.size;
  }

  // A name's window as of now, made if it is new, in the place of the least recently used one when there is no more room.
  use(name: string, now: number): Window {
    const known = this.#windows.get(name);
    if (known) this.#windows.delete(name);
    else if (this.#windows.size >= this.#max) this.#windows.delete(this.#oldest.next().value!);
    const window = known ? rolled(known, now) : { start: now, current: 0, previous: 0 };
    this.#windows.set(name, window);
    return window;
  }

  // The window as it was left, without counting as a use.
  peek(name: string): Window | undefined {
    return this.#windows.get(name);
  }
}
