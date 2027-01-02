// kman's SQLite database. It has one connection and every call is synchronous, so transactions run one at a time. Only
// the control thread opens it.
import fs from "node:fs";
import path from "node:path";
import { DatabaseSync, type StatementSync } from "node:sqlite";
import { noLog, type Logger } from "../token/log.ts";
import { errorCode, errorText } from "../token/text.ts";
import { dropOldCopies } from "./backup.ts";
import { isBusy, StoreError } from "./errors.ts";
import { checkSchema, migrate } from "./migrate.ts";
import { databaseFile, swap, syncFile } from "./swap.ts";
import { Tx } from "./tx.ts";

export { databaseFile };

const dirMode = 0o700;
const fileMode = 0o600;
const busyTimeoutMs = 5000;

export class Store {
  readonly file: string;
  #db: DatabaseSync;
  #epoch = 0;
  readonly #statements = new Map<string, StatementSync>();
  readonly #watchers = new Set<() => void>();

  get epoch(): number {
    return this.#epoch;
  }

  private constructor(file: string) {
    this.file = file;
    this.#db = connect(file);
  }

  // Opens the database in dir, or makes one, keeps it private to this user, and brings its schema up to date.
  static open(dir: string, now: number, log: Logger = noLog): Store {
    const file = path.join(dir, databaseFile);
    try {
      fs.mkdirSync(dir, { recursive: true, mode: dirMode });
      tighten(dir, dirMode, log);
      // SQLite gives the files it puts beside the database the same mode.
      fs.closeSync(fs.openSync(file, fs.constants.O_RDWR | fs.constants.O_CREAT, fileMode));
    } catch (err) {
      throw new Error(`store: open: ${errorText(err)}`, { cause: err });
    }
    let store: Store | undefined;
    try {
      store = new Store(file);
      migrate(store, now, log);
      store.do(checkSchema);
      for (const suffix of ["", "-wal", "-shm"]) tighten(file + suffix, fileMode, log);
      return store;
    } catch (err) {
      store?.close();
      for (let e: unknown = err; e instanceof Error; e = e.cause) if (isBusy(e)) throw new StoreError("held", file, "", err);
      throw err instanceof Error && err.message.startsWith("store: ") ? err : new Error(`store: open ${file}: ${errorText(err)}`, { cause: err });
    }
  }

  // Runs fn in one transaction, which commits when fn returns and rolls back when it throws. fn can't wait for anything.
  do<T>(fn: (tx: Tx) => T & (T extends Promise<unknown> ? never : unknown)): T {
    try {
      this.#db.exec("BEGIN IMMEDIATE"); // the write lock now, not halfway through
    } catch (err) {
      throw new Error(`store: begin: ${(err as Error).message}`, { cause: err });
    }
    let result: T & (T extends Promise<unknown> ? never : unknown);
    let changed = false;
    let after: readonly (() => void)[] = [];
    try {
      const tx = new Tx(this.#db, this.#statements);
      const before = this.#watchers.size > 0 ? tx.changes() : 0;
      result = fn(tx);
      changed = this.#watchers.size > 0 && tx.changes() - tx.quiet > before;
      after = tx.after;
      this.#db.exec("COMMIT");
    } catch (err) {
      if (this.#db.isTransaction) this.#db.exec("ROLLBACK");
      throw err;
    }
    if (changed) this.#tell();
    for (const run of after) run();
    return result;
  }

  // The same, for a change that must outlast a power cut from the moment this returns. Any other may be lost to one, and never
  // a part of it.
  durably<T>(fn: (tx: Tx) => T & (T extends Promise<unknown> ? never : unknown)): T {
    this.#db.exec("PRAGMA synchronous = FULL");
    try {
      return this.do(fn);
    } finally {
      this.#db.exec("PRAGMA synchronous = NORMAL");
    }
  }

  // Empties the write-ahead log, which holds what was replaced lately. The database itself holds none of it: secure_delete
  // has it overwritten. Returns whether it could, which another process that reads the database keeps it from.
  forgetReplaced(waitMs = busyTimeoutMs): boolean {
    return this.#waiting(waitMs, () => {
      try {
        return this.#db.prepare("PRAGMA wal_checkpoint(TRUNCATE)").get()!["busy"] === 0;
      } catch (err) {
        if (isBusy(err)) return false;
        throw err;
      }
    });
  }

  // Puts the database of stage, which prepareBackup made ready, in the place of this one, which is kept as
  // kman.db.before-restore. When it throws, the store goes on with the database it had. stage is the caller's to remove.
  replace(stage: string, waitMs = busyTimeoutMs): void {
    const next = path.join(stage, databaseFile);
    try {
      if (fs.existsSync(`${next}-wal`)) throw new Error(`${next} is in use`);
      syncFile(next);
      // To leave this mode takes that nobody else has the database open, and folds the write-ahead log into it.
      this.#waiting(waitMs, () => this.#db.exec("PRAGMA journal_mode = DELETE"));
    } catch (err) {
      if (isBusy(err)) throw new StoreError("held", this.file, "", err);
      throw new Error(`store: replace: ${errorText(err)}`, { cause: err });
    }
    this.close();
    let swapped: ReturnType<typeof swap> | undefined;
    try {
      swapped = swap(this.file, next);
      this.#connect();
      this.do(checkSchema);
    } catch (err) {
      this.close();
      swapped?.undo();
      this.#connect();
      throw new Error(`store: replace: ${errorText(err)}`, { cause: err });
    }
    // The new one is in place, so what goes wrong now costs only a copy.
    try {
      swapped.keep();
      const dir = path.dirname(this.file);
      for (const name of fs.readdirSync(stage)) if (name.startsWith(`${databaseFile}.pre-`)) fs.renameSync(path.join(stage, name), path.join(dir, name));
      dropOldCopies(dir);
    } catch {}
    this.#epoch++;
    this.#tell();
  }

  #connect(): void {
    this.#statements.clear();
    this.#db = connect(this.file);
  }

  // Runs what waits at most this long for another process that has the database.
  #waiting<T>(ms: number, run: () => T): T {
    this.#db.exec(`PRAGMA busy_timeout = ${ms}`);
    try {
      return run();
    } finally {
      this.#db.exec(`PRAGMA busy_timeout = ${busyTimeoutMs}`);
    }
  }

  #tell(): void {
    for (const tell of this.#watchers) tell();
  }

  // Calls changed after each transaction that changed something, whoever it was for. It says only that, so a watcher
  // reads again to learn what, but not before changed has returned. Returns what ends the watching.
  watch(changed: () => void): () => void {
    this.#watchers.add(changed);
    return () => void this.#watchers.delete(changed);
  }

  version(): number {
    return this.#db.prepare("PRAGMA user_version").get()!["user_version"] as number;
  }

  // Writes a consistent copy to file, which must be empty.
  vacuumInto(file: string): void {
    this.#db.prepare("VACUUM INTO ?").run(file);
  }

  // Gives pages that a prune freed back to the file system, at most this many, so that it doesn't hold the database for
  // long. Without it a pruned database keeps its size. Returns whether there is more to give back.
  reclaim(pages: number): boolean {
    const free = () => this.#db.prepare("PRAGMA freelist_count").get()!["freelist_count"] as number;
    const before = free();
    if (before === 0) return false;
    this.#db.exec(`PRAGMA incremental_vacuum(${pages})`);
    const after = free();
    return after > 0 && after < before; // a database that is not in incremental mode gives nothing back
  }

  // Folds the write-ahead log into the database.
  close(): void {
    this.#epoch++;
    if (this.#db.isOpen) this.#db.close();
  }
}

function connect(file: string): DatabaseSync {
  const db = new DatabaseSync(file, { timeout: busyTimeoutMs, enableForeignKeyConstraints: true });
  // auto_vacuum first: it can't be changed once there is a table.
  try {
    db.enableDefensive(true);
    db.exec(`PRAGMA auto_vacuum = INCREMENTAL; PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL;
      PRAGMA trusted_schema = OFF; PRAGMA journal_size_limit = 67108864; PRAGMA secure_delete = ON`);
  } catch (err) {
    db.close();
    throw err;
  }
  return db;
}

function tighten(file: string, want: number, log: Logger): void {
  if (process.platform === "win32") return; // it has no such bits
  let mode: number;
  try {
    mode = fs.statSync(file).mode & 0o777;
  } catch (err) {
    if (errorCode(err) === "ENOENT") return;
    throw err;
  }
  if (mode === want) return;
  fs.chmodSync(file, want);
  log.warn("tightened permissions", { path: file, was: modeText(mode), now: modeText(want) });
}

const modeText = (mode: number) => `-${Array.from("rwxrwxrwx", (c, i) => (mode & (0o400 >> i) ? c : "-")).join("")}`;
