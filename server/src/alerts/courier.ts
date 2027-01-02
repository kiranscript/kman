import { alertDelivered, alertFailed, alertRetry, dueAlerts, nextDue, type AlertChannel, type OutboxAlert } from "../store/alerts.ts";
import type { Store } from "../store/store.ts";
import type { Tx } from "../store/tx.ts";
import type { Logger } from "../token/log.ts";

// What an attempt came to. The reason never holds the channel's address.
export type Outcome = { ok: true } | { ok: false; reason: string; permanent?: boolean; retryAfterMs?: number };

export type CourierOptions = {
  store: Store;
  now: () => number;
  log: Logger;
  attempt: (channel: AlertChannel, waiting: OutboxAlert, stop: AbortController) => Promise<Outcome>;
};

export const rescanMs = 30_000; // the longest that anything waits with nothing due
const atOnce = 50; // alerts read at a time
const giveUpAfterMs = 24 * 60 * 60 * 1000;

// 5 s after the first attempt that failed, doubling, and at most 15 min.
const backoffMs = (attempts: number) => Math.min(5000 * 2 ** Math.min(attempts - 1, 10), 15 * 60 * 1000);

// Delivers one channel's alerts, one after the other. Each channel has a courier of its own, so that one which hangs or
// fails holds up no other (SPEC §9).
export class Courier {
  readonly #channel: AlertChannel;
  readonly #options: CourierOptions;
  readonly #unrecorded = new Map<number, Outcome>(); // of alerts whose outcome could not be saved, which are not sent again
  readonly #stop = new AbortController();
  #timer: NodeJS.Timeout | undefined;
  #busy = false;
  #again = false;

  constructor(channel: AlertChannel, options: CourierOptions) {
    [this.#channel, this.#options] = [channel, options];
  }

  // Looks at the outbox now, or once the round that runs has ended.
  wake(): void {
    if (this.#busy) this.#again = true;
    else void this.#work();
  }

  // Flags an active round to re-query the outbox before its next ordinary alert (without touching the store now).
  preempt(): void {
    if (this.#busy) this.#again = true;
  }

  // Ends at once, with the attempt that is on its way: what it would have delivered stays in the outbox.
  stop(): void {
    clearTimeout(this.#timer);
    this.#stop.abort();
  }

  async #work(): Promise<void> {
    clearTimeout(this.#timer);
    [this.#busy, this.#again] = [true, false];
    const wait = await this.#round();
    this.#busy = false;
    if (!this.#stop.signal.aborted) this.#timer = setTimeout(() => void this.#work(), this.#again ? 0 : wait);
  }

  // Sends what is due, and returns how long to wait before the next round.
  async #round(): Promise<number> {
    const { store, now, log, attempt } = this.#options;
    const { id, name } = this.#channel;
    let due: OutboxAlert[];
    try {
      due = store.do((tx) => dueAlerts(tx, id, now(), atOnce));
    } catch (err) {
      log.error("alerts: could not read the outbox", { channel: name, err: err as Error });
      return rescanMs;
    }
    for (const waiting of due) {
      // Preempt ordinary backlog immediately if a wake arrived (e.g. a newly queued priority canary alert).
      if (!waiting.priority && this.#again) return 0;
      const outcome = this.#unrecorded.get(waiting.id) ?? (await attempt(this.#channel, waiting, this.#stop));
      if (this.#stop.signal.aborted) return 0;
      try {
        store.do((tx) => record(tx, waiting, outcome, now()));
        this.#unrecorded.delete(waiting.id);
      } catch (err) {
        this.#unrecorded.set(waiting.id, outcome);
        log.error("alerts: could not record an attempt", { alert: waiting.id, err: err as Error });
        return rescanMs;
      }
    }
    if (due.length === atOnce) return 0;
    try {
      const next = store.do((tx) => nextDue(tx, id));
      return next === undefined ? rescanMs : Math.min(Math.max(next - now(), 0), rescanMs);
    } catch {
      return rescanMs;
    }
  }
}

function record(tx: Tx, { id, createdAt, attempts }: OutboxAlert, outcome: Outcome, now: number): void {
  if (outcome.ok) return alertDelivered(tx, id, now);
  const { reason, permanent = false, retryAfterMs = 0 } = outcome;
  if (permanent) return alertFailed(tx, id, now, reason);
  if (now - createdAt >= giveUpAfterMs) return alertFailed(tx, id, now, `given up after 24h0m0s: ${reason}`);
  alertRetry(tx, id, now + Math.max(backoffMs(attempts + 1), retryAfterMs), reason);
}
