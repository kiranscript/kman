import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { bench } from "../../testing/admin.ts";
import { stagePrefix } from "../store/swap.ts";
import { createBackup } from "./backup.ts";

const owner = { actor: "owner", clientIP: "127.0.0.1" };

test("createBackup writes a consistent private SQLite copy, audits it, and cleans up its staging directory", async (t) => {
  const b = await bench(t);
  const download = await createBackup(b.admin, owner);
  assert.match(download.name, /^kman-backup-\d{8}T\d{6}Z\.db$/);
  assert.ok(download.size > 0);
  assert.equal(fs.readFileSync(download.file).subarray(0, 16).toString("latin1"), "SQLite format 3\0");
  if (process.platform !== "win32") assert.equal(fs.statSync(download.file).mode & 0o777, 0o600);
  const db = new DatabaseSync(download.file, { readOnly: true });
  assert.equal(db.prepare("SELECT count(*) AS n FROM audit_log").get()!["n"], 0); // copy taken before audit entry
  db.close();
  assert.deepEqual(b.audit().map((e) => [e.actor, e.action, e.targetKind, e.targetId]), [["owner", "backup.create", "store", "install"]]);
  download.cleanup();
  assert.equal(fs.existsSync(download.file), false);
  const dataDir = path.dirname(b.store.file);
  assert.deepEqual(fs.readdirSync(dataDir).filter((name) => name.startsWith(stagePrefix.backup)), []);
});

test("createBackup rejects an empty caller and removes staged files if the backup fails", async (t) => {
  const b = await bench(t, { backup: () => Promise.reject(new Error("disk full")) });
  await assert.rejects(createBackup(b.admin, { actor: "", clientIP: "" }), /no caller/);
  await assert.rejects(createBackup(b.admin, owner), /disk full/);
  const dataDir = path.dirname(b.store.file);
  assert.deepEqual(fs.readdirSync(dataDir).filter((name) => name.startsWith(stagePrefix.backup)), []);
  assert.equal(b.audit().length, 0);
});
