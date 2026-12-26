// Saves what the meter counts, which is on the gateway thread, in the store, which is on the control thread.
import { saveEveryMs, type Meter } from "../meter/meter.ts";
import type { SpendRow } from "../store/spend.ts";
import type { Logger } from "../token/log.ts";

export type SaverOptions = {
  meter: Meter;
  save: (rows: SpendRow[]) => Promise<void>; // resolves once the store holds them, and rejects when it never will
  log: Logger;
};

export class Saver {
  readonly #options: SaverOptions;
  readonly #ticker: NodeJS.Timeout;
  #saving: Promise<Error | undefined> | undefined; // the last save, until it is answered

  constructor(options: SaverOptions) {
    this.#options = options;
    this.#ticker = setInterval(() => void this.#tick(), saveEveryMs);
  }

  // One that isn't answered is not sent again, nor followed by another: it may still be on its way, and to add it twice
  // would charge twice. The meter fails closed on it in the end.
  async #tick(): Promise<void> {
    if (this.#saving) return;
    const err = await this.#save();
    if (err) this.#options.log.error("spend could not be flushed", { err });
  }

  #save(): Promise<Error | undefined> {
    const { meter, save } = this.#options;
    const rows = meter.takeUnsaved();
    if (!rows) return Promise.resolve(undefined);
    const saving = save(rows).then(
      () => {
        meter.saved();
        return undefined;
      },
      (err: Error) => {
        meter.notSaved(rows);
        return err;
      },
    );
    this.#saving = saving;
    void saving.then(() => {
      if (this.#saving === saving) this.#saving = undefined;
    });
    return saving;
  }

  // Saves what is left, for a kman whose requests have all ended. A save that failed is tried once more.
  async finish(withinMs: number): Promise<void> {
    this.stop();
    const late = Promise.withResolvers<Error>();
    const timer = setTimeout(() => late.resolve(new Error(`the store did not answer in ${withinMs / 1000} s`)), withinMs);
    const err = await Promise.race([late.promise, this.#last()]);
    clearTimeout(timer);
    if (err) this.#options.log.error("the last spend could not be saved", { err });
  }

  async #last(): Promise<Error | undefined> {
    await Promise.all([this.#saving, this.#save()]);
    return this.#save();
  }

  stop(): void {
    clearInterval(this.#ticker);
  }
}
