import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { errorText } from "../token/text.ts";
import type { Logger } from "../token/log.ts";

const keep = 2;
const named = /^kman\.db\.pre-(\d{4})$/;

// Copies the database as it is before it is migrated to schema version to, as kman.db.pre-<version>, and keeps the
// newest two such copies.
export function copyAside(db: { file: string; vacuumInto(file: string): void }, to: number, log: Logger): void {
  const copy = `${db.file}.pre-${String(to).padStart(4, "0")}`;
  try {
    // One left by a failed attempt at the same upgrade: the database has not changed since.
    fs.rmSync(copy, { force: true });
    writeCopy(db, copy);
  } catch (err) {
    throw new Error(`store: copy before migrating: ${errorText(err)}`, { cause: err });
  }
  log.info("copied the database before migrating", { copy });
  dropOldCopies(path.dirname(db.file));
}

export function dropOldCopies(dir: string): void {
  const copies = fs.readdirSync(dir).filter((name) => named.test(name)).sort();
  for (const old of copies.slice(0, -keep)) fs.rmSync(path.join(dir, old));
}

function writeCopy(db: { vacuumInto(file: string): void }, copy: string): void {
  // SQLite fills an empty file, so the copy is private from the start.
  fs.closeSync(fs.openSync(copy, "wx", 0o600));
  try {
    db.vacuumInto(copy);
  } catch (err) {
    fs.rmSync(copy, { force: true });
    throw err;
  }
}

// Writes a consistent copy of the database in file to another, which must not exist, while kman goes on writing. It holds
// ciphertext only, as the database does. It takes seconds when the database is large, so kman does it in a thread of its
// own, with a connection of its own.
export function makeBackup(file: string, to: string): void {
  try {
    const db = new DatabaseSync(file, { readOnly: true, timeout: 5000 });
    try {
      writeCopy({ vacuumInto: (copy) => void db.prepare("VACUUM INTO ?").run(copy) }, to);
    } finally {
      db.close();
    }
  } catch (err) {
    throw new Error(`store: back up: ${errorText(err)}`, { cause: err });
  }
}
