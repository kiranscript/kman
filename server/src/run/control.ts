// The gateway thread's hold on the control thread.
import { getAsset } from "node:sea";
import { Worker } from "node:worker_threads";
import type { Start, ToControl, ToGateway } from "./messages.ts";

export const startControlThread = (start: Start): Worker => new Worker(getAsset("control-thread.js", "utf8"), { eval: true, name: "control", workerData: start });

export type Change = Extract<ToGateway, { type: "change" }>;
export type Settings = Extract<ToGateway, { type: "settings" }>;

export class Control {
  readonly loaded: Promise<void>; // the first change is applied
  readonly listening: Promise<void>;
  readonly listenerFailed: Promise<Error>;
  // Rejects when the thread could not start, or ended without being told to. Everything that waits for the thread must
  // race this: kman does not run with one thread.
  readonly died: Promise<never>;
  readonly #worker: Worker;
  readonly #ended = Promise.withResolvers<void>();
  #stopping = false;
  #probe: PromiseWithResolvers<void> | undefined;

  // apply and set put a change into effect for the next request.
  constructor(worker: Worker, apply: (change: Change) => void, set: (settings: Settings) => void) {
    const [loaded, listening, listenerFailed, died] = [Promise.withResolvers<void>(), Promise.withResolvers<void>(), Promise.withResolvers<Error>(), Promise.withResolvers<never>()];
    this.#worker = worker;
    [this.loaded, this.listening, this.listenerFailed, this.died] = [loaded.promise, listening.promise, listenerFailed.promise, died.promise];
    this.died.catch(() => {}); // it may happen while nobody waits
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
        case "listening":
          return listening.resolve();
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
      await Promise.race([this.#probe.promise, this.died, late.promise]);
    } finally {
      clearTimeout(timer);
    }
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
