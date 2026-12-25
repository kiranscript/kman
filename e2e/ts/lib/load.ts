// Clients that send requests through kman as fast as it answers them, and the
// upstream that answers those at once. They have threads of their own, so that they
// hold up neither the test's clock nor the alert receivers.
import { once } from "node:events";
import { Worker } from "node:worker_threads";
import type { T } from "./suite.ts";
import { eventually } from "./wait.ts";

const threads = 2; // of clients: with the upstream's and the test's, a CI machine's four

export type LoadThread = { role: "upstream" } | { role: "clients"; addr: string; secret: string; clients: number; first: number; answered: SharedArrayBuffer };

export interface Load {
  /** The upstream. */
  host: string;
  port: number;
  /** Starts the clients. They stop when the test ends. */
  run(addr: string, secret: string): void;
  /** How many requests have been answered with a 200. */
  answered(): number;
  /** Waits until every client has had an answer since this call. */
  everyClientAnswered(): Promise<void>;
}

/** Starts the upstream of a load of this many clients, each with one request at a time. */
export async function startLoad(t: T, clients: number): Promise<Load> {
  const start = (data: LoadThread): Worker => {
    const worker = new Worker(new URL("./load-thread.ts", import.meta.url), { workerData: data });
    worker.on("error", (err) => t.fail(`a load thread failed: ${String(err)}`));
    t.cleanup(async () => {
      await worker.terminate();
    });
    return worker;
  };
  const shared = new SharedArrayBuffer(clients * Int32Array.BYTES_PER_ELEMENT);
  const counts = new Int32Array(shared);
  const [port] = (await once(start({ role: "upstream" }), "message")) as [number];
  return {
    host: "127.0.0.1",
    port,
    run(addr, secret) {
      for (let i = 0; i < threads; i++) {
        const [first, end] = [i, i + 1].map((n) => Math.round((n * clients) / threads)) as [number, number];
        start({ role: "clients", addr, secret, clients: end - first, first, answered: shared });
      }
    },
    answered: () => counts.reduce((sum, n) => sum + n, 0),
    async everyClientAnswered() {
      const before = counts.slice();
      const waiting = () => counts.reduce((sum, n, i) => (n === before[i] ? sum + 1 : sum), 0);
      await eventually(() => waiting() === 0 || undefined, () => `${waiting()} of ${clients} clients had no answer`, { timeout: 30_000 });
    },
  };
}
