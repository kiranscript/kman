import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test, type TestContext } from "node:test";
import { tempDir } from "../../testing/files.ts";
import { createDataKey, currentDataKey, replaceDataKey, sealedSecrets, type DataKey, type SealedSecret } from "./datakeys.ts";
import { Store } from "./store.ts";

const now = Date.UTC(2026, 11, 1);
const text = (bytes: Uint8Array) => Buffer.from(bytes).toString();
const old = (what: string) => Buffer.from(`OLD-SEALED-BYTES-${what}-0123456789`);
const fresh = (what: string) => Buffer.from(`NEW-SEALED-BYTES-${what}-0123456789`);

const oldKey: DataKey = { id: "dek_old", wrapped: old("wrapped"), nonce: old("nonce"), fingerprint: "mkf_old" };
const newKey: DataKey = { id: "dek_new", wrapped: fresh("wrapped"), nonce: fresh("nonce"), fingerprint: "mkf_new" };

// A store with a live and a deleted row of each table that holds sealed secrets, large enough to fill pages of their own.
function sealedStore(t: TestContext): { dir: string; store: Store } {
  const dir = tempDir(t);
  const store = Store.open(dir, now);
  t.after(() => store.close());
  store.do((tx) => {
    createDataKey(tx, oldKey, now);
    tx.exec(`INSERT INTO upstreams (id, name, profile, host, port, tls, created_at, updated_at, generation) VALUES ('up_1', 'one', 'generic', 'example.com', 443, 1, 1, 1, 1)`);
    for (const [id, deleted] of [["cr_live", null], ["cr_gone", 5]] as const) {
      tx.run("credential", `INSERT INTO credentials (id, upstream_id, name, ciphertext, nonce, dek_id, last4, created_at, generation, deleted_at) VALUES (?1, 'up_1', ?1, ?2, ?3, 'dek_old', '', 1, 1, ?4)`,
        id, Buffer.concat(Array.from({ length: 300 }, () => old(id))), old(`${id}-nonce`), deleted);
    }
    for (const [id, deleted] of [["ch_live", null], ["ch_gone", 5]] as const) {
      tx.run("channel", `INSERT INTO alert_channels (id, name, kind, config_ciphertext, nonce, dek_id, display_host, min_severity, created_at, updated_at, generation, deleted_at) VALUES (?1, ?1, 'webhook', ?2, ?3, 'dek_old', '', 'low', 1, 1, 1, ?4)`,
        id, old(id), old(`${id}-nonce`), deleted);
    }
  });
  return { dir, store };
}

const resealed = (secrets: SealedSecret[]) => secrets.map((secret) => ({ ...secret, ciphertext: fresh(secret.id), nonce: fresh(`${secret.id}-nonce`), dataKeyId: "dek_new" }));

test("a new data key takes the place of the old one, with every live secret, and nothing of the old one is left on disk", (t) => {
  const { dir, store } = sealedStore(t);
  const secrets = store.do(sealedSecrets);
  assert.deepEqual(secrets.map(({ kind, id, dataKeyId }) => [kind, id, dataKeyId]), [["credential", "cr_live", "dek_old"], ["channel", "ch_live", "dek_old"]]);
  const before = store.do((tx) => tx.one<{ generation: number }>("meta", "SELECT generation FROM meta")).generation;
  store.durably((tx) => replaceDataKey(tx, "dek_old", newKey, resealed(secrets), now));
  assert.equal(store.forgetReplaced(), true);

  store.do((tx) => {
    assert.deepEqual([currentDataKey(tx).id, tx.all("keys", "SELECT dek_id FROM data_keys").length], ["dek_new", 1]);
    assert.deepEqual(sealedSecrets(tx).map(({ id, ciphertext, dataKeyId }) => [id, text(ciphertext), dataKeyId]), [
      ["cr_live", text(fresh("cr_live")), "dek_new"],
      ["ch_live", text(fresh("ch_live")), "dek_new"],
    ]);
    for (const table of ["credentials", "alert_channels"]) {
      const rows = tx.all<{ key: string; generation: number }>("rows", `SELECT dek_id AS key, generation FROM ${table}`);
      assert.deepEqual(rows.map((row) => ({ ...row })), [1, 2].map(() => ({ key: "dek_new", generation: before + 1 })));
    }
    assert.equal(tx.one<{ n: number }>("cleared", "SELECT length(ciphertext) + length(nonce) AS n FROM credentials WHERE id = 'cr_gone'").n, 0);
  });
  // While the store is open, as well as after.
  const found = () => fs.readdirSync(dir).filter((name) => fs.readFileSync(path.join(dir, name)).includes("OLD-SEALED-BYTES"));
  assert.deepEqual(found(), []);
  store.close();
  assert.deepEqual(found(), []);
});

test("a data key is not replaced while a live secret would stay behind, or when it is not the current one", (t) => {
  const { store } = sealedStore(t);
  const secrets = resealed(store.do(sealedSecrets));
  assert.throws(() => store.do((tx) => replaceDataKey(tx, "dek_old", newKey, secrets.slice(1), now)), /FOREIGN KEY constraint failed/);
  assert.throws(() => store.do((tx) => replaceDataKey(tx, "dek_other", newKey, secrets, now)), /retire data key dek_other: not found/);
  assert.throws(() => store.do((tx) => replaceDataKey(tx, "dek_old", newKey, [...secrets, { ...secrets[0], id: "cr_gone" }], now)), /reseal cr_gone: not found/);
  assert.deepEqual([store.do(currentDataKey).id, store.do(sealedSecrets).map(({ ciphertext }) => text(ciphertext).slice(0, 3))], ["dek_old", ["OLD", "OLD"]]);
});

test("the store says when the old data key can't be cleared, as while another process still reads it", (t) => {
  const { store } = sealedStore(t);
  const reader = new DatabaseSync(store.file);
  t.after(() => reader.close());
  reader.exec("BEGIN; SELECT * FROM credentials");
  store.durably((tx) => replaceDataKey(tx, "dek_old", newKey, resealed(sealedSecrets(tx)), now));
  assert.equal(store.forgetReplaced(1), false);
  assert.equal(store.do(currentDataKey).id, "dek_new");
  reader.exec("COMMIT");
  assert.equal(store.forgetReplaced(1), true);
});
