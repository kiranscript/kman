// The schema moves forward one migration at a time, each in a transaction of its own. A released migration never
// changes.
import type { Logger } from "../token/log.ts";
import { copyAside } from "./backup.ts";
import { StoreError } from "./errors.ts";
import { migrate0001 } from "./schema/0001.ts";
import { migrate0002 } from "./schema/0002.ts";
import { migrate0003 } from "./schema/0003.ts";
import { migrate0004 } from "./schema/0004.ts";
import type { Tx } from "./tx.ts";

export type Migration = (tx: Tx, now: number) => void;

// migrations[i] takes user_version from i to i+1.
const migrations: Migration[] = [migrate0001, migrate0002, migrate0003, migrate0004];

export const schemaVersion = migrations.length;

type Database = {
  file: string;
  version(): number;
  do(fn: (tx: Tx) => void): void;
  vacuumInto(file: string): void;
};

export function migrate(db: Database, now: number, log: Logger): void {
  const from = db.version();
  if (from > schemaVersion) throw new StoreError("newer_schema", "", `: the database is at schema ${from} and this kman knows up to ${schemaVersion}`);
  if (from === schemaVersion) return;
  // A new database has nothing to keep. Any other is copied first, so that an upgrade can be undone.
  if (from > 0) {
    copyAside(db, schemaVersion, log);
    log.info("migrating the database; a large one can take minutes", { from, to: schemaVersion });
  }
  for (let version = from + 1; version <= schemaVersion; version++) {
    try {
      db.do((tx) => {
        migrations[version - 1](tx, now);
        tx.exec(`PRAGMA user_version = ${version}`);
      });
    } catch (err) {
      throw new Error(`store: migration ${String(version).padStart(4, "0")}: ${(err as Error).message}`, { cause: err });
    }
  }
}

// What migration 0002 creates. It grew before v0.3.0, so a database made by an earlier build of it is at the same
// version and lacks the later parts: better one clear error than whatever query first touches what is missing.
const grown = ["events_by_key", "baseline_places", "key_learning", "canaries", "incidents", "detections", "known_sources"];

export function checkSchema(tx: Tx): void {
  const missing = grown.filter((name) => tx.one<{ n: number }>("check the schema", `SELECT count(*) AS n FROM sqlite_master WHERE type IN ('table', 'index') AND name = ?`, name).n === 0);
  if (tx.one<{ n: number }>("check the schema", `SELECT count(*) AS n FROM pragma_table_info('events') WHERE name = 'client'`).n === 0) missing.unshift("events.client");
  if (missing.length > 0) throw new StoreError("stale_schema", "", `: it lacks ${missing.join(", ")}; rebuild the data directory (unreleased migration changed)`);
}
