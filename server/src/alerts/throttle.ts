// Holds what happens again and again to one alert in a window, and counts what it held back.
const most = 4096; // subjects remembered

export class Throttle {
  readonly #windowMs: number;
  readonly #last = new Map<string, { at: number; held: number }>();

  constructor(windowMs: number) {
    this.#windowMs = windowMs;
  }

  // Counts this many more of a subject that alerted within the window, or returns false when there is one to alert on.
  holds(subject: string, now: number, more: number): boolean {
    const last = this.#last.get(subject);
    if (!last || now - last.at >= this.#windowMs) return false;
    last.held += more;
    return true;
  }

  // How many were held back since a subject last alerted.
  held(subject: string): number {
    return this.#last.get(subject)?.held ?? 0;
  }

  // Begins a window for a subject that has now alerted, with this many held back already.
  alerted(subject: string, now: number, held: number): void {
    if (!this.#last.has(subject) && this.#last.size >= most) for (const [id, { at }] of this.#last) if (now - at >= this.#windowMs) this.#last.delete(id);
    this.#last.set(subject, { at: now, held });
  }
}
