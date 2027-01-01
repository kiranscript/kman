const failuresBeforeWait = 3;
const baseWaitMs = 1000;
const maxWaitMs = 5 * 60_000;
const forgetAfterMs = 15 * 60_000;
const maxAddresses = 4096;

type Failures = { count: number; last: number; until: number }; // until when nothing is tried

const none: Failures = { count: 0, last: 0, until: 0 };

// How long to wait after wrong passwords: for the address they came from, and for every address, because an attacker has
// more than one.
export class Backoff {
  readonly #byAddress = new Map<string, Failures>();
  #all = none;

  get size(): number {
    return this.#byAddress.size;
  }

  // How many milliseconds are left until a password from address may be tried, or 0.
  wait(address: string, now: number): number {
    return Math.max(0, this.#all.until - now, (this.#byAddress.get(address)?.until ?? 0) - now);
  }

  failed(address: string, now: number): void {
    this.#all = next(this.#all, now);
    const failures = next(this.#byAddress.get(address) ?? none, now);
    this.#byAddress.delete(address);
    if (this.size >= maxAddresses) for (const [known, was] of this.#byAddress) if (forgotten(was, now)) this.#byAddress.delete(known);
    // When none can be forgotten, the one that has been quiet for longest makes room.
    if (this.size >= maxAddresses) this.#byAddress.delete(this.#byAddress.keys().next().value!);
    this.#byAddress.set(address, failures);
  }

  succeeded(address: string): void {
    this.#all = none;
    this.#byAddress.delete(address);
  }

  reset(): void {
    this.#all = none;
    this.#byAddress.clear();
  }
}

const forgotten = ({ last, until }: Failures, now: number) => now >= until && now - last >= forgetAfterMs;

function next(was: Failures, now: number): Failures {
  const count = (forgotten(was, now) ? 0 : was.count) + 1;
  const until = count < failuresBeforeWait ? was.until : now + Math.min(baseWaitMs * 2 ** (count - failuresBeforeWait), maxWaitMs);
  return { count, last: now, until };
}
