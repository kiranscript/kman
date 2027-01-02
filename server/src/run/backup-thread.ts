// A worker thread for slow read/check SQLite work (backups and restore preparation), so neither the gateway thread nor the
// control thread is stalled while VACUUM INTO, quick_check, or migrations run on a large database. Each call opens and
// closes its own connection, so the idle worker never holds kman.db open.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { parentPort } from "node:worker_threads";
import { makeBackup } from "../store/backup.ts";
import { StoreError, type Problem } from "../store/errors.ts";
import { prepareBackup, type Backup } from "../store/restore.ts";
import { errorText } from "../token/text.ts";

export type BackupRequest =
  | { type: "backup"; id: number; from: string; to: string }
  | { type: "prepare"; id: number; stage: string; now: number }
  | { type: "stop" };

export type BackupReply =
  | { id: number; ok: true; backup?: Backup }
  | { id: number; ok: false; error: string; problem?: Problem };

const niceness = 10;
const port = parentPort!;

if (process.platform === "linux") {
  try {
    os.setPriority(Number(path.basename(fs.readlinkSync("/proc/thread-self"))), niceness);
  } catch {
    // Best-effort under restricted container seccomp profiles.
  }
}

port.on("message", (message: BackupRequest) => {
  if (message.type === "stop") {
    port.close();
    return;
  }
  try {
    if (message.type === "backup") {
      makeBackup(message.from, message.to);
      port.postMessage({ id: message.id, ok: true } satisfies BackupReply);
    } else {
      const backup = prepareBackup(message.stage, message.now);
      port.postMessage({ id: message.id, ok: true, backup } satisfies BackupReply);
    }
  } catch (err) {
    const reply: BackupReply = {
      id: message.id,
      ok: false,
      error: errorText(err),
      ...(err instanceof StoreError ? { problem: err.problem } : {}),
    };
    port.postMessage(reply);
  }
});
