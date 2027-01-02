import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test, type TestContext } from "node:test";
import { fixture, tempDir, write } from "../../testing/files.ts";
import { makeBackup } from "./backup.ts";
import { createDataKey } from "./datakeys.ts";
import { inspectBackup, prepareBackup } from "./restore.ts";
import { databaseFile, Store } from "./store.ts";
import { putSetting } from "./settings.ts";
import { tidyDataDir } from "./swap.ts";

const now = Date.UTC(2026, 11, 1);
const windows = process.platform === "win32";

const names = (store: Store) => store.do((tx) => tx.all<{ key: string }>("names", "SELECT key FROM settings ORDER BY key").map(({ key }) => key));
const put = (store: Store, name: string) => store.do((tx) => putSetting(tx, name, "1", now));

// A store whose one setting is name.
function storeWith(t: TestContext, name: string): { dir: string; store: Store } {
  const dir = tempDir(t);
  const store = Store.open(dir, now);
  t.after(() => store.close());
  store.do((tx) => createDataKey(tx, { id: `dek_${name}`, wrapped: new Uint8Array([1]), nonce: new Uint8Array([2]), fingerprint: "mkf_1" }, now));
  put(store, name);
  return { dir, store };
}

// A directory beside the store's database that holds content as a backup to put in its place.
function staged(dir: string, content: Uint8Array): string {
  const stage = fs.mkdtempSync(path.join(dir, `${databaseFile}.restoring-`));
  write(stage, databaseFile, content);
  return stage;
}

function backupOf(t: TestContext, store: Store): Buffer {
  const file = path.join(tempDir(t), "backup.db");
  makeBackup(store.file, file);
  return fs.readFileSync(file);
}

test("a backup is private, holds what was committed, and is made while the store is written to", (t) => {
  const { store } = storeWith(t, "one");
  const file = path.join(tempDir(t), "backup.db");
  store.do((tx) => {
    putSetting(tx, "uncommitted", "1", now);
    makeBackup(store.file, file);
  });
  if (!windows) assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  assert.throws(() => makeBackup(store.file, file), /file exists/);
  const { schemaVersion, dataKey } = inspectBackup(file);
  assert.deepEqual([schemaVersion, dataKey.id], [4, "dek_one"]);
  const db = new DatabaseSync(file, { readOnly: true });
  assert.deepEqual(db.prepare("SELECT key FROM settings").all().map((row) => row["key"]), ["one"]);
  db.close();
});

test("what is no whole backup of kman's is refused with what is wrong with it, and is not changed", (t) => {
  const dir = tempDir(t);
  const database = (name: string, sql: string) => {
    const db = new DatabaseSync(path.join(dir, name));
    db.exec(sql);
    db.close();
    return path.join(dir, name);
  };
  const { store } = storeWith(t, "one");
  const whole = backupOf(t, store);
  const damaged = Buffer.from(whole);
  damaged.fill(0xff, 5 * 4096, 9 * 4096);
  const without = write(dir, "without.db", whole);
  database("without.db", "DELETE FROM data_keys");
  for (const [file, message] of [
    [write(dir, "text.db", "not a database at all"), /text\.db is not a kman database: file is not a database$/],
    [database("other.db", "CREATE TABLE t (a)"), /other\.db is not a kman database: it has no schema$/],
    [database("app.db", "CREATE TABLE t (a); PRAGMA user_version = 3"), /app\.db is not a kman database: no such table: meta$/],
    [database("newer.db", "CREATE TABLE t (a); PRAGMA user_version = 99"), /newer\.db: database schema is newer than this kman: it is at schema 99 and this kman knows up to 4$/],
    [write(dir, "damaged.db", damaged), /damaged\.db is damaged: /],
    [without, /without\.db holds no current data key, so no master key could open it$/],
    [path.join(dir, "gone.db"), /^store: stat .*gone\.db: no such file or directory$/],
  ] as const) {
    const before = fs.existsSync(file) ? fs.readFileSync(file) : undefined;
    assert.throws(() => inspectBackup(file), (err: Error) => message.test(err.message) || assert.fail(err.message));
    if (before) assert.deepEqual(fs.readFileSync(file), before);
  }
  assert.ok(!fs.readdirSync(dir).some((name) => /-(wal|shm|journal)$/.test(name)));
});

test("a restore puts the backup in place, keeps what was there, and the store goes on with it", (t) => {
  const { dir, store } = storeWith(t, "backed-up");
  const backup = backupOf(t, store);
  put(store, "later");
  let told = 0;
  store.watch(() => told++);
  const stage = staged(dir, backup);
  assert.deepEqual(prepareBackup(stage, now).secrets, []);
  store.replace(stage);
  assert.deepEqual([names(store), told], [["backed-up"], 1]);
  put(store, "after");
  assert.deepEqual([names(store), told], [["after", "backed-up"], 2]);
  store.close();
  fs.rmSync(stage, { recursive: true });
  assert.deepEqual(fs.readdirSync(dir).sort(), [databaseFile, `${databaseFile}.before-restore`]);
  if (!windows) for (const name of fs.readdirSync(dir)) assert.equal(fs.statSync(path.join(dir, name)).mode & 0o777, 0o600, name);

  const undone = tempDir(t);
  write(undone, databaseFile, fs.readFileSync(path.join(dir, `${databaseFile}.before-restore`)));
  const before = Store.open(undone, now);
  assert.deepEqual(names(before), ["backed-up", "later"]);
  before.close();
});

test("an older backup is migrated before it is put in place, and the copy from before that is kept", (t) => {
  const { dir, store } = storeWith(t, "one");
  const stage = staged(dir, fixture("v0.3.1.db"));
  const { schemaVersion, secrets } = prepareBackup(stage, now);
  assert.ok(schemaVersion < 4 && secrets.length > 0);
  store.replace(stage);
  assert.equal(store.version(), 4);
  store.close();
  fs.rmSync(stage, { recursive: true });
  assert.deepEqual(fs.readdirSync(dir).sort(), [databaseFile, `${databaseFile}.before-restore`, `${databaseFile}.pre-0004`]);
});

test("a restore is refused while another process uses the database, and leaves everything as it was", (t) => {
  const { dir, store } = storeWith(t, "one");
  const stage = staged(dir, backupOf(t, store));
  put(store, "two");
  prepareBackup(stage, now);
  const other = new DatabaseSync(store.file);
  other.prepare("SELECT count(*) FROM settings").get();
  assert.throws(() => store.replace(stage, 1), /another process holds the database/);
  assert.deepEqual(names(store), ["one", "two"]);
  other.close();
  put(store, "three");
  store.replace(stage, 1);
  assert.deepEqual(names(store), ["one"]);
});

test("a restore that fails halfway leaves the database that was there, in use", (t) => {
  const { dir, store } = storeWith(t, "one");
  put(store, "two");
  const stage = staged(dir, Buffer.from("no database"));
  assert.throws(() => store.replace(stage), /^Error: store: replace: /);
  assert.deepEqual(names(store), ["one", "two"]);
  put(store, "three");
  assert.ok(!fs.existsSync(path.join(dir, `${databaseFile}.before-restore`)));
  assert.throws(() => store.replace(path.join(dir, "nowhere")), /^Error: store: replace: /);
  assert.deepEqual(names(store), ["one", "three", "two"]);
});

// What a kill can leave: each state that the directory is in between two steps. The test of the built kman kills it.
test("whatever a kill in the middle of a restore leaves, the next start has one whole database and cleans up", (t) => {
  const make = (state: (dir: string, live: string, stage: string) => void) => {
    const { dir, store } = storeWith(t, "old");
    const backup = backupOf(t, storeWith(t, "new").store);
    store.close();
    const stage = staged(dir, backup);
    prepareBackup(stage, now);
    state(dir, store.file, stage);
    fs.mkdirSync(path.join(dir, `${databaseFile}.backup-abc123`)); // and what a backup leaves
    tidyDataDir(dir);
    const again = Store.open(dir, now);
    const found = names(again);
    again.close();
    return [found[0], fs.readdirSync(dir).sort().join(" ")];
  };
  const aside = (live: string) => `${live}.before-restore`;
  assert.deepEqual(make(() => {}), ["old", databaseFile]);
  assert.deepEqual(make((_, live) => fs.linkSync(live, `${aside(live)}.new`)), ["old", databaseFile]);
  assert.deepEqual(make((_, live) => fs.writeFileSync(`${aside(live)}.new.part`, fs.readFileSync(live).subarray(0, 100))), ["old", databaseFile]); // where there are no links, half a copy
  const swapped = (_: string, live: string, stage: string) => {
    fs.linkSync(live, `${aside(live)}.new`);
    fs.renameSync(path.join(stage, databaseFile), live);
  };
  assert.deepEqual(make(swapped), ["new", `${databaseFile} ${databaseFile}.before-restore`]);
});

test("inspectBackup refuses backups with injected views, virtual tables, triggers, or unexpected tables", (t) => {
  const dir = tempDir(t);
  const { store } = storeWith(t, "one");
  const whole = backupOf(t, store);
  const mutated = (name: string, sql: string) => {
    const file = write(dir, name, whole);
    const db = new DatabaseSync(file);
    db.exec(sql);
    db.close();
    return file;
  };
  const cases: [file: string, pattern: RegExp][] = [
    [mutated("with-view.db", "CREATE VIEW evil_view AS SELECT 1"), /unexpected view evil_view/],
    [mutated("with-vtab.db", "CREATE VIRTUAL TABLE evil_vtab USING fts5(content)"), /virtual table evil_vtab/],
    [mutated("with-trig.db", "CREATE TRIGGER evil_trig AFTER INSERT ON settings BEGIN SELECT 1; END"), /unexpected trigger evil_trig/],
    [
      mutated("tampered-trig.db", "DROP TRIGGER audit_log_no_update; CREATE TRIGGER audit_log_no_update BEFORE UPDATE ON audit_log BEGIN SELECT 1; END"),
      /unexpected trigger audit_log_no_update/,
    ],
    [mutated("extra-table.db", "CREATE TABLE evil_extra (x TEXT)"), /unexpected table evil_extra/],
  ];
  for (const [file, pattern] of cases) {
    assert.throws(() => inspectBackup(file), pattern, file);
  }
});
