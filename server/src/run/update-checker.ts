// Opt-in daily update checker (ADR 0008): off until update_check is turned on, starts immediately on enable, cancels
// immediately on disable/stop, and remembers the last good release across transient errors.
import type { UpdateInfo } from "../admin/service.ts";
import { newerRelease, type Release } from "../cmd/update.ts";
import type { Metric } from "../events/metrics.ts";
import { errorText } from "../token/text.ts";

const checkEveryMs = 24 * 60 * 60 * 1000;

export class LiveUpdateChecker {
  readonly #current: string;
  readonly #now: () => number;
  readonly #fetch: (signal: AbortSignal) => Promise<Release>;
  #enabled = false;
  #gen = 0;
  #abort: AbortController | undefined;
  #timer: NodeJS.Timeout | undefined;
  #latest: Release = { tag: "", url: "" };
  #checkedAt: number | undefined;
  #error = "";

  constructor(current: string, now: () => number, fetch: (signal: AbortSignal) => Promise<Release>) {
    this.#current = current;
    this.#now = now;
    this.#fetch = fetch;
  }

  get enabled(): boolean {
    return this.#enabled;
  }

  setEnabled(on: boolean): void {
    if (on === this.#enabled) return;
    this.#enabled = on;
    if (!on) {
      this.#cancel();
      return;
    }
    void this.#loop(++this.#gen);
  }

  stop(): void {
    this.#enabled = false;
    this.#cancel();
  }

  status(): UpdateInfo {
    if (!this.#enabled) {
      return { enabled: false, current: "", latest: "", available: false, url: "", error: "" };
    }
    const available = this.#latest.tag !== "" ? (newerRelease(this.#current, this.#latest.tag) ?? false) : false;
    return {
      enabled: true,
      current: this.#current,
      latest: this.#latest.tag,
      available,
      url: this.#latest.url,
      checked_at: this.#checkedAt,
      error: this.#error,
    };
  }

  metric(): Metric {
    return {
      name: "kman_update_available",
      help: "1 when the opt-in update check has found a newer kman release, else 0.",
      type: "gauge",
      samples: () => [{ value: this.status().available ? 1 : 0 }],
    };
  }

  #cancel(): void {
    this.#gen++;
    clearTimeout(this.#timer);
    this.#timer = undefined;
    this.#abort?.abort();
    this.#abort = undefined;
  }

  async #loop(gen: number): Promise<void> {
    const controller = new AbortController();
    this.#abort = controller;
    try {
      const release = await this.#fetch(controller.signal);
      if (gen !== this.#gen || controller.signal.aborted) return;
      this.#latest = release;
      this.#checkedAt = this.#now();
      this.#error = "";
    } catch (err) {
      if (gen !== this.#gen || controller.signal.aborted) return;
      this.#checkedAt = this.#now();
      this.#error = errorText(err).trim();
    } finally {
      if (this.#abort === controller) this.#abort = undefined;
    }
    if (gen !== this.#gen) return;
    this.#timer = setTimeout(() => void this.#loop(gen), checkEveryMs);
  }
}
