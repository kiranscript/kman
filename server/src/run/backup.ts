// The control thread's handle on the maintenance worker (backup-thread.ts). Starts lazily once and serializes SQLite
// backup/restore-preparation jobs so only one runs at a time, and drain() guarantees no connection is open before a swap.
import { getAsset, isSea } from "node:sea";
import { Worker } from "node:worker_threads";
import { StoreError } from "../store/errors.ts";
import type { Backup } from "../store/restore.ts";
import type { BackupReply, BackupRequest } from "./backup-thread.ts";

export class MaintenanceWorker {
  #worker: Worker | undefined;
  #nextId = 0;
  #queue: Promise<void> = Promise.resolve();
  #pending = new Map<number, { resolve: (reply: BackupReply) => void; reject: (err: Error) => void }>();
  #stopped = false;

  backup(from: string, to: string): Promise<void> {
    return this.#enqueue(async () => {
      const reply = await this.#call((id) => ({ type: "backup", id, from, to }));
      if (!reply.ok) throw reconstruct(reply);
    });
  }

  prepare(stage: string, now: number): Promise<Backup> {
    return this.#enqueue(async () => {
      const reply = await this.#call((id) => ({ type: "prepare", id, stage, now }));
      if (!reply.ok) throw reconstruct(reply);
      return reply.backup!;
    });
  }

  // Resolves once every queued job has returned and closed its database connection.
  drain(): Promise<void> {
    return this.#queue;
  }

  async stop(): Promise<void> {
    this.#stopped = true;
    const worker = this.#worker;
    this.#worker = undefined;
    if (!worker) return;
    const exited = new Promise<void>((resolve) => worker.once("exit", () => resolve()));
    try {
      worker.postMessage({ type: "stop" } satisfies BackupRequest);
    } catch {
      await worker.terminate();
    }
    await exited;
  }

  #enqueue<T>(fn: () => Promise<T>): Promise<T> {
    const next = this.#queue.then(fn, fn);
    this.#queue = next.then(() => undefined, () => undefined);
    return next;
  }

  #call(make: (id: number) => BackupRequest): Promise<BackupReply> {
    if (this.#stopped) return Promise.reject(new Error("maintenance worker is stopped"));
    const worker = this.#ensureWorker();
    const id = ++this.#nextId;
    return new Promise((resolve, reject) => {
      this.#pending.set(id, { resolve, reject });
      try {
        worker.postMessage(make(id));
      } catch (err) {
        this.#pending.delete(id);
        reject(err instanceof Error ? err : new Error(String(err)));
      }
    });
  }

  #ensureWorker(): Worker {
    if (this.#worker) return this.#worker;
    const worker = isSea()
      ? new Worker(getAsset("backup-thread.js", "utf8"), { eval: true, name: "backup" })
      : new Worker(new URL("./backup-thread.ts", import.meta.url), { name: "backup" });
    const failAll = (err: Error) => {
      if (this.#worker === worker) this.#worker = undefined;
      for (const wait of this.#pending.values()) wait.reject(err);
      this.#pending.clear();
    };
    worker.on("message", (reply: BackupReply) => {
      const wait = this.#pending.get(reply.id);
      if (!wait) return;
      this.#pending.delete(reply.id);
      wait.resolve(reply);
    });
    worker.on("messageerror", (err) => failAll(err instanceof Error ? err : new Error(String(err))));
    worker.on("error", (err) => failAll(err instanceof Error ? err : new Error(String(err))));
    worker.on("exit", (code) => failAll(new Error(`maintenance worker ended with code ${code}`)));
    this.#worker = worker;
    return worker;
  }
}

function reconstruct(reply: Extract<BackupReply, { ok: false }>): Error {
  if (reply.problem) return Object.assign(new StoreError(reply.problem, ""), { message: reply.error });
  return new Error(reply.error);
}
