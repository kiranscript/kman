// Replaces the master key in its file, for a rekey. The file and the database can't change in one step, so the key that was
// there stays beside the file until the database is known to be under the new one. A kman that was cut off in between finds
// at its next start which of the two its database needs.
import fs from "node:fs";
import path from "node:path";
import { errorCode } from "../token/text.ts";
import { fileSource } from "./keysource.ts";
import { Vault, WrongMasterKey, type WrappedKey } from "./vault.ts";

const keptAt = (file: string) => `${file}.before-rekey`;
const pendingAt = (file: string) => `${file}.new`;

// Puts content, a master key's text form, in the place of file. Call undo when the rekey fails, and keep once it can't.
export function replaceKeyFile(file: string, content: Uint8Array): { undo: () => void; keep: () => void } {
  const [kept, pending] = [keptAt(file), pendingAt(file)];
  const old = fs.readFileSync(file);
  try {
    writeKey(kept, old);
    writeKey(pending, content);
    try {
      fs.renameSync(pending, file);
    } catch (err) {
      fs.rmSync(pending, { force: true });
      throw err;
    }
  } catch (err) {
    fs.rmSync(kept, { force: true });
    throw err;
  } finally {
    old.fill(0);
  }
  syncDir(file);
  return {
    undo: () => {
      fs.renameSync(kept, file);
      syncDir(file);
    },
    keep: () => {
      fs.rmSync(kept, { force: true });
      syncDir(file);
    },
  };
}

// Unlocks with the key in file, or with the one kept beside it by a rekey that was cut off, which then goes back in its
// place.
export async function unlockKeyFile(file: string, dataKey: WrappedKey, warn: (message: string) => void): Promise<Vault> {
  const kept = keptAt(file);
  const interrupted = fs.existsSync(kept);
  let vault: Vault;
  try {
    vault = await Vault.unlock(fileSource(file), dataKey);
    if (interrupted) fs.rmSync(kept, { force: true });
  } catch (err) {
    if (!interrupted || !(err instanceof WrongMasterKey)) throw err;
    try {
      vault = await Vault.unlock(fileSource(kept), dataKey);
    } catch {
      throw err;
    }
    fs.renameSync(kept, file);
    warn("a rekey was cut off before it took effect: the master key from before it is back in its file");
  }
  if (interrupted) {
    fs.rmSync(pendingAt(file), { force: true });
    syncDir(file);
  }
  return vault;
}

function writeKey(file: string, content: Uint8Array): void {
  fs.rmSync(file, { force: true });
  const fd = fs.openSync(file, "wx", 0o600);
  try {
    for (let at = 0; at < content.length; ) at += fs.writeSync(fd, content, at);
    fs.fsyncSync(fd);
  } catch (err) {
    fs.rmSync(file, { force: true });
    throw err;
  } finally {
    fs.closeSync(fd);
  }
  syncDir(file);
}

// So that a rename outlasts a power cut. Not every file system can say so, and Windows never does.
function syncDir(file: string): void {
  try {
    const fd = fs.openSync(path.dirname(file), "r");
    try {
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
  } catch (err) {
    if (errorCode(err) === undefined) throw err;
  }
}
