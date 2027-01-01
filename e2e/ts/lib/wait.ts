import { setTimeout as sleep } from "node:timers/promises";

export { sleep };

/**
 * Polls look until it returns something other than undefined, and returns that.
 * After timeout it fails with what describe says.
 */
export async function eventually<V>(
  look: () => V | undefined | Promise<V | undefined>,
  describe: string | (() => string),
  { timeout = 20_000, every = 50 }: { timeout?: number; every?: number } = {},
): Promise<V> {
  const deadline = Date.now() + timeout;
  for (;;) {
    const got = await look();
    if (got !== undefined) return got;
    if (Date.now() > deadline) throw new Error(`after ${timeout / 1000} s: ${typeof describe === "string" ? describe : describe()}`);
    await sleep(every);
  }
}

/** Waits until the clock passes when, by after milliseconds. */
export async function sleepPast(when: string | Date, after: number): Promise<void> {
  const deadline = new Date(when).getTime() + after;
  while (Date.now() < deadline) await sleep(deadline - Date.now());
}
