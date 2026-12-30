import assert from "node:assert/strict";
import fs from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test, type TestContext } from "node:test";
import { inspect } from "node:util";
import { fixture, fixtureKey, fixtures, tempDir, write } from "../../testing/files.ts";
import { textLogger } from "../token/log.ts";
import { fileSource } from "../vault/keysource.ts";
import { Vault } from "../vault/vault.ts";
import { listCredentials } from "./credentials.ts";
import { createDataKey, currentDataKey } from "./datakeys.ts";
import { StoreError } from "./errors.ts";
import { readMeta } from "./meta.ts";
import { networkOf } from "./places.ts";
import { databaseFile, Store } from "./store.ts";
import type { Tx } from "./tx.ts";

const now = Date.UTC(2026, 11, 1);
const windows = process.platform === "win32";

type Rows = Record<string, unknown>[];

// Looks into a database without the store.
function peek<T>(file: string, look: (all: (sql: string) => Rows, db: DatabaseSync) => T): T {
  const db = new DatabaseSync(file);
  try {
    return look((sql) => db.prepare(sql).all().map((row) => ({ ...row })), db);
  } finally {
    db.close();
  }
}

type All = Parameters<Parameters<typeof peek>[1]>[0];
const schema = (all: All) => all("SELECT type, name, tbl_name, sql FROM sqlite_master ORDER BY type, name");
const tables = (all: All) => all("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name").map((row) => row["name"] as string);

// Every row of every table, in the columns given for it, or in all it has.
function contents(all: All, columns?: Record<string, string[]>): Record<string, Rows> {
  const of = (table: string) => columns?.[table] ?? all(`SELECT name FROM pragma_table_info('${table}')`).map((row) => row["name"] as string);
  const names = columns ? Object.keys(columns) : tables(all);
  return Object.fromEntries(names.map((table) => [table, all(`SELECT ${of(table).map((c) => `"${c}"`).join(", ")} FROM "${table}"`).sort((a, b) => (inspect(a) < inspect(b) ? -1 : 1))]));
}

function installed(t: TestContext, name: string): { dir: string; file: string } {
  const dir = tempDir(t);
  return { dir, file: write(dir, databaseFile, fixture(name)) };
}

for (const name of fixtures) {
  test(`a database of ${name.replace(/\.db$/, "")} opens with its data intact, after a copy was put aside`, async (t) => {
    const { dir, file } = installed(t, name);
    const [version, before] = peek(file, (all) => [all("PRAGMA user_version")[0]["user_version"], contents(all)] as const);
    const logged: string[] = [];
    const store = Store.open(dir, now, textLogger((line) => logged.push(line), () => now));
    const vault = await Vault.unlock(fileSource(fixtureKey), store.do(currentDataKey));
    const credentials = store.do(listCredentials);
    assert.ok(credentials.length > 0);
    for (const credential of credentials) assert.match(Buffer.from(vault.open(credential.id, credential)).toString(), /fixture/);
    store.close();

    const columns = Object.fromEntries(Object.entries(before).map(([table, rows]) => [table, Object.keys(rows[0] ?? {})]).filter(([, names]) => names.length > 0)) as Record<string, string[]>;
    const kept = peek(file, (all) => contents(all, columns));
    for (const table of Object.keys(columns)) assert.deepEqual(kept[table], before[table], table);

    const copy = `${file}.pre-0004`;
    if (version === 4) {
      assert.deepEqual([fs.readdirSync(dir), logged], [[databaseFile], []]);
      return;
    }
    assert.deepEqual(fs.readdirSync(dir).sort(), [databaseFile, path.basename(copy)]);
    assert.deepEqual(peek(copy, (all) => [all("PRAGMA user_version")[0]["user_version"], contents(all)]), [version, before]);
    if (!windows) assert.equal(fs.statSync(copy).mode & 0o777, 0o600);
    assert.deepEqual(
      logged.map((line) => line.replace(/^time=\S+ /, "")),
      [`level=INFO msg="copied the database before migrating" copy=${copy}\n`, `level=INFO msg="migrating the database; a large one can take minutes" from=${String(version)} to=4\n`],
    );
  });
}

// The v0.4.0 fixture was made by Go's kman at the same schema version.
test("a new database and an upgraded one have exactly the schema that Go's kman gives them", (t) => {
  const go = peek(installed(t, "v0.4.0.db").file, schema);
  const fresh = tempDir(t);
  Store.open(fresh, now).close();
  assert.deepEqual(peek(path.join(fresh, databaseFile), schema), go);
  for (const name of fixtures) {
    const { dir, file } = installed(t, name);
    Store.open(dir, now).close();
    assert.deepEqual(peek(file, schema), go, name);
  }
});

test("a new database has one meta row and no copy", (t) => {
  const dir = path.join(tempDir(t), "a #b?c%20d".replace("?", windows ? "" : "?"), "data");
  const store = Store.open(dir, now);
  const meta = store.do(readMeta);
  assert.deepEqual([meta.createdAt, meta.generation, store.version()], [now, 0, 4]);
  assert.match(meta.installId, /^[0-9A-Za-z_-]+$/);
  assert.ok(fs.existsSync(path.join(dir, `${databaseFile}-wal`)));
  store.close();
  assert.deepEqual(fs.readdirSync(dir), [databaseFile], "the write-ahead log is still there");
  const again = Store.open(dir, now + 1);
  assert.deepEqual(again.do(readMeta), meta);
  again.close();
});

test("the store's connection has kman's pragmas", (t) => {
  const store = Store.open(tempDir(t), now);
  t.after(() => store.close());
  const want = { journal_mode: "wal", synchronous: 1, foreign_keys: 1, trusted_schema: 0, auto_vacuum: 2, journal_size_limit: 67108864, secure_delete: 1 };
  for (const [name, value] of Object.entries(want)) assert.deepEqual(Object.values(store.do((tx) => tx.one<object>(name, `PRAGMA ${name}`))), [value], name);
  assert.deepEqual(Object.values(store.do((tx) => tx.one<object>("busy_timeout", "PRAGMA busy_timeout"))), [5000]);
});

test("what the store makes is private, and what is not is made so", { skip: windows && "Unix permission bits" }, (t) => {
  const dir = path.join(tempDir(t), "data");
  const modes = () => [dir, ...["", "-wal", "-shm"].map((suffix) => path.join(dir, databaseFile + suffix))].map((file) => fs.statSync(file).mode & 0o777);
  const first = Store.open(dir, now);
  assert.deepEqual(modes(), [0o700, 0o600, 0o600, 0o600]);
  first.close();
  fs.chmodSync(dir, 0o755);
  fs.chmodSync(path.join(dir, databaseFile), 0o644);
  const logged: string[] = [];
  const second = Store.open(dir, now, textLogger((line) => logged.push(line), () => now));
  t.after(() => second.close());
  assert.deepEqual(modes(), [0o700, 0o600, 0o600, 0o600]);
  assert.match(logged[0], /level=WARN msg="tightened permissions" path=\S+data was=-rwxr-xr-x now=-rwx------\n$/);
});

test("a transaction that throws leaves nothing, and the store goes on", (t) => {
  const store = Store.open(tempDir(t), now);
  t.after(() => store.close());
  const key = { id: "dek_1", wrapped: new Uint8Array([1]), nonce: new Uint8Array([2]), fingerprint: "mkf_1" };
  assert.throws(
    () =>
      store.do((tx) => {
        createDataKey(tx, key, now);
        throw new Error("changed my mind");
      }),
    { message: "changed my mind" },
  );
  assert.throws(() => store.do(currentDataKey), (err) => err instanceof StoreError && err.problem === "not_found" && err.message === "store: current data key: not found");
  store.do((tx) => createDataKey(tx, key, now));
  const { fingerprint, wrapped } = store.do(currentDataKey);
  assert.deepEqual([fingerprint, [...wrapped]], ["mkf_1", [1]]);
  assert.throws(() => store.do((tx) => createDataKey(tx, { ...key, id: "dek_2" }, now)), (err) => err instanceof StoreError && err.problem === "conflict");
});

test("a watcher hears of committed changes, and of nothing else", (t) => {
  const store = Store.open(tempDir(t), 0);
  t.after(() => store.close());
  let heard = 0;
  const stop = store.watch(() => heard++);
  const add = (tx: Tx) => tx.run("add", "INSERT INTO settings VALUES (?, '1', 0, 1) ON CONFLICT DO UPDATE SET updated_at = updated_at + 1", "x");
  store.do((tx) => void tx.all("read", "SELECT * FROM settings"));
  assert.throws(() => store.do((tx) => {
    add(tx);
    throw new Error("no");
  }), /no/);
  store.do((tx) => tx.quietly(() => add(tx)));
  assert.equal(heard, 0);
  store.do((tx) => {
    tx.quietly(() => add(tx));
    add(tx);
    add(tx);
  });
  assert.equal(heard, 1);
  stop();
  store.do(add);
  assert.equal(heard, 1);
});

test("a whole number is bound as one, so that SQL divides it as one", (t) => {
  const store = Store.open(tempDir(t), now);
  t.after(() => store.close());
  assert.deepEqual({ ...store.do((tx) => tx.one<object>("divide", "SELECT ? / 2 AS half, typeof(?) AS real, typeof(?) AS flag", 3, 1.5, true)) }, { half: 1, real: "real", flag: "integer" });
});

const problem = (want: string) => (err: unknown) => err instanceof StoreError && err.problem === want;

test("a database another process holds, a newer one and a stale one are each refused as what they are", { timeout: 20_000 }, (t) => {
  const { dir, file } = installed(t, "v0.4.0.db");
  const holder = new DatabaseSync(file);
  holder.exec("PRAGMA locking_mode = EXCLUSIVE; BEGIN EXCLUSIVE");
  assert.throws(() => Store.open(dir, now), problem("held"));
  holder.close();
  peek(file, (_, db) => db.exec("PRAGMA user_version = 5"));
  assert.throws(() => Store.open(dir, now), (err) => problem("newer_schema")(err) && (err as Error).message.endsWith(": the database is at schema 5 and this kman knows up to 4"));
  peek(file, (_, db) => db.exec("PRAGMA user_version = 4; DROP TABLE canaries; ALTER TABLE events DROP COLUMN client"));
  assert.throws(() => Store.open(dir, now), (err) => problem("stale_schema")(err) && (err as Error).message.endsWith(": it lacks events.client, canaries; rebuild the data directory (unreleased migration changed)"));
  assert.throws(() => Store.open(write(tempDir(t), "file", ""), now), /^Error: store: open: /);
  const garbage = tempDir(t);
  write(garbage, databaseFile, "not a database, but long enough to be looked at as if it were one".repeat(20));
  assert.throws(() => Store.open(garbage, now), /^Error: store: open .*kman\.db: .*not a database/);
});

test("the newest two copies are kept", (t) => {
  const { dir } = installed(t, "v0.3.1.db");
  for (const version of ["0001", "0002", "0003", "0004"]) write(dir, `${databaseFile}.pre-${version}`, "older");
  write(dir, `${databaseFile}.pre-restore`, "not one of them");
  Store.open(dir, now).close();
  assert.deepEqual(fs.readdirSync(dir).sort(), ["", ".pre-0003", ".pre-0004", ".pre-restore"].map((suffix) => databaseFile + suffix));
});

const minute = 60_000;
const hour = 60 * minute;
const start = Date.UTC(2026, 10, 20, 9);

test("an upgrade fills each key's places, learning period and callers from the events already stored", (t) => {
  const { dir, file } = installed(t, "v0.1.0.db");
  peek(file, (_, db) =>
    db.exec(`INSERT INTO events (ts, key_id, kind, client_ip, country, asn, status) VALUES
      (${start}, 'kkkk1111', 'request', '203.0.113.7', 'DE', 3320, 200),
      (${start + minute}, 'kkkk1111', 'blocked', '203.0.113.8', 'DE', 3320, 403),
      (${start + 2 * minute}, NULL, 'blocked', '198.51.100.1', NULL, NULL, 401)`),
  );
  Store.open(dir, now).close();
  peek(file, (all) => {
    const seen = { key_id: "kkkk1111", first_seen: start, last_seen: start + minute, count: 1, blocked: 1 };
    assert.deepEqual(all("SELECT key_id, kind, value, first_seen, last_seen, count, blocked FROM baseline_places ORDER BY kind"), [
      { ...seen, kind: "asn", value: "3320" },
      { ...seen, kind: "country", value: "DE" },
      { ...seen, kind: "network", value: "203.0.113.0/24" },
    ]);
    assert.deepEqual(all("SELECT key_id, started_at FROM key_learning"), [{ key_id: "kkkk1111", started_at: start }]);
    assert.deepEqual(all("SELECT count(client) AS clients FROM events"), [{ clients: 0 }]);
    const bucket = { key_id: "kkkk1111", client: "", country: "DE", asn: 3320, requests: 1, blocked: 1, first_seen: start, last_seen: start + minute };
    assert.deepEqual(all("SELECT * FROM caller_buckets ORDER BY span").map((row) => ({ ...row })), [
      { ...bucket, span: hour, start },
      { ...bucket, span: 24 * hour, start: start - 9 * hour },
    ]);
  });
});

type Golden = { networks: { address: string; want: string }[] };

test("an address counts in the network that Go's kman counts it in", () => {
  const { networks } = createRequire(import.meta.url)("../../../golden/data/detections.json") as Golden;
  for (const { address, want } of networks) assert.equal(networkOf(address), want, address);
});

test("afterCommit runs only after a transaction commits", (t) => {
  const store = Store.open(tempDir(t), now);
  t.after(() => store.close());
  const ran: string[] = [];
  store.do((tx) => {
    tx.afterCommit(() => ran.push("first"));
    tx.afterCommit(() => ran.push("second"));
    assert.deepEqual(ran, []);
  });
  assert.deepEqual(ran, ["first", "second"]);
  assert.throws(
    () =>
      store.do((tx) => {
        tx.afterCommit(() => ran.push("rolled back"));
        throw new Error("boom");
      }),
    /boom/,
  );
  assert.deepEqual(ran, ["first", "second"]);
});
