import type { DatabaseSync, SQLInputValue, StatementSync } from "node:sqlite";
import { StoreError, sqliteCode } from "./errors.ts";

const uniqueness = [2067, 1555]; // SQLITE_CONSTRAINT_UNIQUE and SQLITE_CONSTRAINT_PRIMARYKEY

export type Value = SQLInputValue | boolean;

// One transaction, handed to the function given to Store.do. The repos are functions that take it. Each statement says
// what it is for, which its error then names.
export class Tx {
  readonly #db: DatabaseSync;
  readonly #statements: Map<string, StatementSync>;
  #generation = 0;
  #quiet = 0;
  readonly #after: (() => void)[] = [];

  constructor(db: DatabaseSync, statements: Map<string, StatementSync>) {
    this.#db = db;
    this.#statements = statements;
  }

  // Runs statements that take no values, such as a schema.
  exec(sql: string): void {
    this.#db.exec(sql);
  }

  // Returns how many rows it changed.
  run(what: string, sql: string, ...values: Value[]): number {
    return Number(this.#typed(what, () => this.#prepare(sql).run(...values.map(bind))).changes);
  }

  all<Row>(what: string, sql: string, ...values: Value[]): Row[] {
    return this.#typed(what, () => this.#prepare(sql).all(...values.map(bind)) as Row[]);
  }

  // The one row, which is not_found when there is none.
  one<Row>(what: string, sql: string, ...values: Value[]): Row {
    const row = this.#typed(what, () => this.#prepare(sql).get(...values.map(bind)));
    if (row === undefined) throw new StoreError("not_found", what);
    return row as Row;
  }

  // Takes the generation of this transaction's changes, once however often it is asked for. Every row a gateway reads
  // carries that of its last change.
  generation(): number {
    this.#generation ||= this.one<{ generation: number }>("next generation", `UPDATE meta SET generation = generation + 1 WHERE id = 1 RETURNING generation`).generation;
    return this.#generation;
  }

  // A count that rises with every row changed.
  changes(): number {
    return this.one<{ changes: number }>("count changes", "SELECT total_changes() AS changes").changes;
  }

  // Runs fn, whose changes are no news to whoever watches the store.
  quietly<T>(fn: () => T): T {
    const before = this.changes();
    try {
      return fn();
    } finally {
      this.#quiet += this.changes() - before;
    }
  }

  // How many of the changes were made quietly.
  get quiet(): number {
    return this.#quiet;
  }

  // Runs fn after this transaction commits. Nothing runs if it rolls back.
  afterCommit(fn: () => void): void {
    this.#after.push(fn);
  }

  get after(): readonly (() => void)[] {
    return this.#after;
  }

  // The rows one at a time, for more than fit in memory.
  *each<Row>(what: string, sql: string, ...values: Value[]): Generator<Row> {
    const rows = this.#typed(what, () => this.#db.prepare(sql).iterate(...values.map(bind)));
    for (;;) {
      const next = this.#typed(what, () => rows.next());
      if (next.done) return;
      yield next.value as Row;
    }
  }

  #prepare(sql: string): StatementSync {
    let statement = this.#statements.get(sql);
    if (!statement) this.#statements.set(sql, (statement = this.#db.prepare(sql)));
    return statement;
  }

  #typed<T>(what: string, query: () => T): T {
    try {
      return query();
    } catch (err) {
      if (uniqueness.includes(sqliteCode(err))) throw new StoreError("conflict", what, "", err);
      throw new Error(`store: ${what}: ${(err as Error).message}`, { cause: err });
    }
  }
}

// node:sqlite binds every JavaScript number as REAL, which would turn a division in SQL into a fraction.
function bind(value: Value): SQLInputValue {
  if (typeof value === "boolean") return value ? 1n : 0n;
  return Number.isInteger(value) ? BigInt(value as number) : value;
}
