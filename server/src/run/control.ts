// The gateway thread's hold on the control thread.
import { getAsset } from "node:sea";
import { Worker } from "node:worker_threads";
import type { Meter } from "../meter/meter.ts";
import type { DatabaseFiles } from "../policy/geoip.ts";
import type { Prices } from "../pricing/table.ts";
import type { SpendRow } from "../store/spend.ts";
import type { ServedDashboard, Start, ToControl, ToGateway } from "./messages.ts";
import type { Batch } from "./outbox.ts";

export const startControlThread = (start: Start): Worker => {
  const env = start.demo ? Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.toUpperCase().startsWith("KMAN_"))) : undefined;
  return new Worker(getAsset("control-thread.js", "utf8"), { eval: true, name: "control", workerData: start, ...(env && { env }) });
};

export type Change = Extract<ToGateway, { type: "change" }>;
export type Settings = Extract<ToGateway, { type: "settings" }>;
export type Restore = Extract<ToGateway, { type: "restore" }>;

// What the control thread sets and reads of the gateway thread's spend and live reloads.
export type Spending = {
  meter: Meter;
  prices: Prices;
  now: () => number;
  onGeoIP?: (files: DatabaseFiles) => void;
  onRestore?: (message: Restore) => void;
};

export class Control {
  readonly loaded: Promise<void>; // the first change is applied
  readonly listening: Promise<ServedDashboard | undefined>;
  readonly listenerFailed: Promise<Error>;
  // Rejects when the thread could not start, or ended without being told to. Everything that waits for the thread must
  // race this: kman does not run with one thread.
  readonly died: Promise<never>;
  readonly #worker: Worker;
  readonly #ended = Promise.withResolvers<void>();
  #stopping = false;
  #probe: PromiseWithResolvers<void> | undefined;
  readonly #saves = new Map<number, PromiseWithResolvers<void>>();
  #lastSave = 0;
  #epoch = 0;
  #events: PromiseWithResolvers<void> | undefined; // the batch on its way
  #demo: PromiseWithResolvers<void> | undefined;
  #dead: Error | undefined;

  // apply and set put a change into effect for the next request.
  constructor(worker: Worker, apply: (change: Change) => void, set: (settings: Settings) => void, { meter, prices, now, onGeoIP, onRestore }: Spending) {
    const [loaded, listening, listenerFailed, died] = [Promise.withResolvers<void>(), Promise.withResolvers<ServedDashboard | undefined>(), Promise.withResolvers<Error>(), Promise.withResolvers<never>()];
    this.#worker = worker;
    [this.loaded, this.listening, this.listenerFailed, this.died] = [loaded.promise, listening.promise, listenerFailed.promise, died.promise];
    // Once, and not by a race for each: a promise that lasts as long as kman holds on to every race it is in.
    this.died.catch((err: Error) => {
      this.#dead = err;
      this.#probe?.reject(err);
      for (const save of this.#saves.values()) save.reject(err);
      this.#events?.reject(err);
      this.#demo?.reject(err);
    });
    worker.on("message", (message: ToGateway) => {
      switch (message.type) {
        case "change":
          try {
            apply(message);
          } catch (err) {
            // It is stored, so the snapshot here is now a wrong one, and may allow what the change was to stop.
            return died.reject(new Error(`the gateway thread could not apply a change: ${trace(err)}`, { cause: err }));
          }
          this.#send({ type: "applied", id: message.id });
          return loaded.resolve();
        case "settings":
          set(message);
          return this.#send({ type: "applied", id: message.id });
        case "meter":
          return meter.load(message.timeZone, message.rows);
        case "prices":
          prices.setOverrides(message.overrides);
          return this.#send({ type: "applied", id: message.id });
        case "geoip":
          try {
            onGeoIP?.(message.files);
          } catch (err) {
            return died.reject(new Error(`the gateway thread could not apply GeoIP databases: ${trace(err)}`, { cause: err }));
          }
          return this.#send({ type: "applied", id: message.id });
        case "restore":
          try {
            this.#epoch = message.epoch;
            onRestore?.(message);
          } catch (err) {
            return died.reject(new Error(`the gateway thread could not apply a restore: ${trace(err)}`, { cause: err }));
          }
          return this.#send({ type: "applied", id: message.id });
        case "spend saved":
          return this.#saved(message.id, message.error);
        case "events taken":
          return this.#events?.resolve();
        case "read spend": {
          const at = now();
          return this.#send({ type: "spend", id: message.id, spend: message.keyIds.map((id) => meter.spend(id, at)) });
        }
        case "listening":
          return listening.resolve(message.dashboard);
        case "demo seeded":
          if (message.error === "") this.#demo?.resolve();
          else this.#demo?.reject(new Error(message.error));
          this.#demo = undefined;
          return;
        case "failed":
          return died.reject(new Error(message.error));
        case "listener failed":
          return listenerFailed.resolve(new Error(message.error));
        case "probed":
          if (message.error === "") this.#probe?.resolve();
          else this.#probe?.reject(new Error(message.error));
          this.#probe = undefined;
      }
    });
    worker.on("messageerror", (err) => died.reject(err));
    worker.on("error", (err) => died.reject(new Error(`the control thread failed: ${trace(err)}`, { cause: err })));
    worker.on("exit", (code) => {
      if (!this.#stopping || code !== 0) died.reject(new Error(`the control thread ended with code ${code}`)); // keeps what "error" said
      this.#ended.resolve();
    });
  }

  listen(proxyURL: string): void {
    this.#send({ type: "listen", proxyURL });
  }

  async seedDemo(): Promise<void> {
    if (this.#dead) throw this.#dead;
    this.#demo = Promise.withResolvers();
    this.#send({ type: "seed demo" });
    await this.#demo.promise;
  }

  abortDemo(): void {
    if (!this.#dead) this.#send({ type: "abort demo" });
  }

  // Whether the store takes writes. A thread that is too busy to answer in time fails this one, and is not asked again
  // until it has answered.
  async probe(timeoutMs: number): Promise<void> {
    if (!this.#probe) {
      this.#probe = Promise.withResolvers();
      this.#probe.promise.catch(() => {}); // it may answer after nobody waits
      this.#send({ type: "probe" });
    }
    const late = Promise.withResolvers<never>();
    const timer = setTimeout(() => late.reject(new Error(`the store did not answer in ${timeoutMs / 1000} s`)), timeoutMs);
    try {
      await Promise.race([this.#probe.promise, late.promise]);
    } finally {
      clearTimeout(timer);
    }
  }

  // Adds spend to what is stored. It rejects when the store did not take it. While there is no answer it may still do so.
  async save(rows: SpendRow[]): Promise<void> {
    if (this.#dead) throw this.#dead;
    const id = ++this.#lastSave;
    const saved = Promise.withResolvers<void>();
    this.#saves.set(id, saved);
    this.#send({ type: "save spend", id, epoch: this.#epoch, rows });
    await saved.promise;
  }

  // Hands a batch of events over, and resolves once it is taken.
  async take(batch: Batch): Promise<void> {
    if (this.#dead) throw this.#dead;
    this.#events = Promise.withResolvers();
    this.#send({ type: "events", epoch: this.#epoch, ...batch });
    await this.#events.promise;
  }

  #saved(id: number, error: string): void {
    const save = this.#saves.get(id);
    this.#saves.delete(id);
    if (error === "") save?.resolve();
    else save?.reject(new Error(error));
  }

  // Returns once the thread has ended, its store closed.
  async stop(graceMs: number): Promise<void> {
    this.#stopping = true;
    this.#send({ type: "stop", graceMs });
    await Promise.race([this.#ended.promise, this.died]);
  }

  #send(message: ToControl): void {
    this.#worker.postMessage(message);
  }
}

// An error with where it came from. Node puts the source line before that, which says nothing in a bundle.
function trace(err: unknown): string {
  if (!(err instanceof Error)) return String(err);
  const { stack = "", name, message } = err;
  const from = stack.indexOf(`${name}: ${message}`);
  return from < 0 ? `${name}: ${message}` : stack.slice(from);
}
