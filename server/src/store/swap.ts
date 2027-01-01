// Puts another database file in the place of the one that is there, which is kept as kman.db.before-restore. A kill or a power
// cut between any two steps leaves one whole database, the old or the new, and tidyDataDir puts the rest right.
import fs from "node:fs";
import path from "node:path";
import { errorCode } from "../token/text.ts";

export const databaseFile = "kman.db"; // in the data directory

// What a restore and a backup make in the data directory for as long as they run. Nothing else there has such a name.
export const stagePrefix = { restore: `${databaseFile}.restoring-`, backup: `${databaseFile}.backup-` };

const aside = (file: string) => `${file}.before-restore`;
const settingAside = (file: string) => `${aside(file)}.new`;

// Puts the file at next in the place of file. Neither may be open. Returns what undoes it, until kept is called.
export function swap(file: string, next: string): { undo: () => void; keep: () => void } {
  const old = settingAside(file);
  setAside(file, old);
  try {
    fs.renameSync(next, file); // from here on it is the new one
  } catch (err) {
    fs.rmSync(old, { force: true });
    throw err;
  }
  syncDir(path.dirname(file));
  return {
    undo: () => {
      for (const suffix of ["-wal", "-shm"]) fs.rmSync(file + suffix, { force: true }); // which are not the old one's
      fs.renameSync(old, file);
      syncDir(path.dirname(file));
    },
    keep: () => {
      fs.renameSync(old, aside(file));
      syncDir(path.dirname(file));
    },
  };
}

// Gives the file a second name, or copies it where the file system has no such thing.
function setAside(file: string, old: string): void {
  fs.rmSync(old, { force: true });
  try {
    fs.linkSync(file, old);
  } catch (err) {
    if (errorCode(err) === "ENOENT") throw err;
    const part = `${old}.part`; // so that old is never half a copy
    fs.rmSync(part, { force: true });
    copy(file, part);
    fs.renameSync(part, old);
  }
}

function copy(from: string, to: string): void {
  const input = fs.openSync(from, "r");
  try {
    const output = fs.openSync(to, "wx", 0o600);
    try {
      const part = new Uint8Array(1 << 20);
      for (let got; (got = fs.readSync(input, part)) > 0; ) for (let at = 0; at < got; ) at += fs.writeSync(output, part, at, got - at);
      fs.fsyncSync(output);
    } finally {
      fs.closeSync(output);
    }
  } catch (err) {
    fs.rmSync(to, { force: true });
    throw err;
  } finally {
    fs.closeSync(input);
  }
}

export function syncFile(file: string): void {
  const fd = fs.openSync(file, "r+"); // Windows syncs only what is open to write
  try {
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
}

// So that a rename outlasts a power cut. Windows can't, and doesn't need it.
export function syncDir(dir: string): void {
  if (process.platform === "win32") return;
  const fd = fs.openSync(dir, "r");
  try {
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
}

// Finishes what a restore or a backup that was cut off left in the data directory. Call it before the store is opened, in
// the one process that may be restoring.
export function tidyDataDir(dir: string): void {
  let names: string[];
  try {
    names = fs.readdirSync(dir);
  } catch {
    return; // to open the store says what is wrong with it
  }
  for (const name of names) if (Object.values(stagePrefix).some((prefix) => name.startsWith(prefix))) fs.rmSync(path.join(dir, name), { recursive: true, force: true });
  const file = path.join(dir, databaseFile);
  const old = settingAside(file);
  fs.rmSync(`${old}.part`, { force: true });
  const inode = (file: string) => fs.statSync(file, { bigint: true, throwIfNoEntry: false })?.ino;
  const kept = inode(old);
  if (kept === undefined) return;
  if (kept === inode(file)) fs.rmSync(old); // the restore had not come to its swap
  else fs.renameSync(old, aside(file));
}
