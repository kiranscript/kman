// Streams a consistent encrypted copy of the database to the caller (SPEC §3). The copy is staged in the data directory
// (private to kman) and deleted once the caller finishes reading it or closes early.
import fs from "node:fs";
import path from "node:path";
import { makeBackup } from "../store/backup.ts";
import { stagePrefix } from "../store/swap.ts";
import { AdminError } from "./errors.ts";
import type { Admin, Caller } from "./service.ts";

export type Download = {
  name: string;
  size: number;
  file: string;
  cleanup: () => void;
};

export async function createBackup(admin: Admin, caller: Caller): Promise<Download> {
  if (caller.actor === "") throw new AdminError("unauthorized", "no caller: every admin command needs an actor");
  const { store, now, backup } = admin.options;
  const at = now();
  const stage = fs.mkdtempSync(path.join(path.dirname(store.file), stagePrefix.backup));
  const file = path.join(stage, "kman.backup");
  const cleanup = () => fs.rmSync(stage, { recursive: true, force: true });
  try {
    await (backup ? backup(store.file, file) : Promise.resolve(makeBackup(store.file, file)));
    await admin.command(caller, ({ audit }) => {
      audit({ action: "backup.create", kind: "store", id: "install" });
    });
    const { size } = fs.statSync(file);
    const stamp = new Date(at).toISOString().replace(/[-:]|\.\d+/g, "");
    return { name: `kman-backup-${stamp}.db`, size, file, cleanup };
  } catch (err) {
    cleanup();
    throw err;
  }
}
