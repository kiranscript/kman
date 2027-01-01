// What a restore does before it changes anything: it checks a backup in full, and brings it up to this kman's schema. Both
// take seconds when the backup is large, so kman does them in a thread of their own.
import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { pathToFileURL } from "node:url";
import { errorText } from "../token/text.ts";
import { liveSecrets, type DataKey, type SealedSecret } from "./datakeys.ts";
import { StoreError } from "./errors.ts";
import { schemaVersion as newestSchema } from "./migrate.ts";
import { databaseFile, Store } from "./store.ts";
import { syncFile } from "./swap.ts";

export type Backup = {
  schemaVersion: number;
  installId: string;
  dataKey: DataKey; // wrapped under the master key that the backup needs
  secrets: SealedSecret[]; // every live one
};

// Reads a backup, or a copy from before a migration, as it is. Throws for a file that is not a kman database, for a damaged
// one, and for one that a newer kman made.
export function inspectBackup(file: string): Backup {
  try {
    fs.statSync(file);
  } catch (err) {
    throw new Error(`store: ${errorText(err)}`, { cause: err });
  }
  const url = pathToFileURL(file);
  url.search = "?mode=ro&immutable=1"; // so that no log is made beside it
  const isNone = (why: string, cause?: unknown) => new Error(`store: ${file} is not a kman database: ${why}`, { cause });
  let db: DatabaseSync | undefined;
  const ask = <Row>(sql: string): Row[] => {
    try {
      db ??= new DatabaseSync(url);
      return db.prepare(sql).all() as Row[];
    } catch (err) {
      throw isNone((err as Error).message, err);
    }
  };
  try {
    const [{ quick_check: problem }] = ask<{ quick_check: string }>("PRAGMA quick_check(1)");
    if (problem !== "ok") throw new Error(`store: ${file} is damaged: ${problem}`);
    const [{ user_version: schemaVersion }] = ask<{ user_version: number }>("PRAGMA user_version");
    if (schemaVersion > newestSchema) throw new StoreError("newer_schema", file, `: it is at schema ${schemaVersion} and this kman knows up to ${newestSchema}`);
    if (schemaVersion === 0) throw isNone("it has no schema");
    const [meta] = ask<{ id: string }>("SELECT install_id AS id FROM meta WHERE id = 1");
    if (!meta) throw isNone("it does not say which install it is of");
    const [dataKey] = ask<DataKey>("SELECT dek_id AS id, wrapped, nonce, kek_fingerprint AS fingerprint FROM data_keys WHERE retired_at IS NULL");
    if (!dataKey) throw new Error(`store: ${file} holds no current data key, so no master key could open it`);
    return { schemaVersion, installId: meta.id, dataKey, secrets: ask<SealedSecret>(liveSecrets) };
  } finally {
    db?.close();
  }
}

// Checks the backup in stage, a data directory of its own, and migrates it, so that Store.replace can put it in place.
export function prepareBackup(stage: string, now: number): Backup {
  const file = path.join(stage, databaseFile);
  const backup = inspectBackup(file);
  Store.open(stage, now).close();
  syncFile(file);
  return backup;
}
