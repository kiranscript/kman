import { settleKeySecrets } from "../store/keys.ts";
import { retiredForMs } from "./published.ts";
import type { Admin } from "./service.ts";

const longestWaitMs = 60 * 60 * 1000; // so that a secret is forgotten within this long of its time
const retryMs = 60 * 1000;

// Moves what time has decided about secrets: a previous one whose grace has ended becomes a retired one, and a retired one
// kept for 30 days is forgotten. No request waits for it, because the gateway stops a secret at the end of its grace by
// itself. It keeps the store telling the truth, and is no command, so it has no caller and no audit entry (ADR 0004).
export class Settling {
  readonly #admin: Admin;
  #timer: NodeJS.Timeout | undefined;
  #started = false;

  constructor(admin: Admin) {
    this.#admin = admin;
  }

  start(): void {
    this.#started = true;
    this.wake();
  }

  // Settles now, then when the next grace ends, and at least once an hour. A rotation calls it, as its grace may end sooner
  // than any before it.
  wake(): void {
    if (!this.#started) return;
    clearTimeout(this.#timer);
    this.#timer = setTimeout(() => this.wake(), this.#settle());
  }

  stop(): void {
    this.#started = false;
    clearTimeout(this.#timer);
  }

  // Temporarily stops settling and returns a callback that resumes it if it was running.
  pause(): () => void {
    const was = this.#started;
    this.stop();
    return () => {
      if (was) this.start();
    };
  }

  // Returns how long to wait before the next time.
  #settle(): number {
    const { store, now } = this.#admin.options;
    try {
      const next = store.do((tx) => settleKeySecrets(tx, now(), retiredForMs));
      return next === 0 ? longestWaitMs : Math.min(longestWaitMs, Math.max(1, next - now()));
    } catch {
      return retryMs; // a store that is held or full is said to be by whatever else needs it
    }
  }
}
