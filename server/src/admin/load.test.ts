import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import path from "node:path";
import { test } from "node:test";
import { fixture, fixtureKey, tempDir, write } from "../../testing/files.ts";
import { currentDataKey } from "../store/datakeys.ts";
import { databaseFile, Store } from "../store/store.ts";
import { fileSource } from "../vault/keysource.ts";
import { Vault } from "../vault/vault.ts";
import { load } from "./load.ts";

const now = Date.UTC(2026, 11, 1);
const day = 24 * 60 * 60 * 1000;

// Loads the v0.4.0 fixture after sql has changed it.
async function loaded(t: Parameters<typeof tempDir>[0], sql = ""): Promise<ReturnType<typeof load>> {
  const dir = tempDir(t);
  write(dir, databaseFile, fixture("v0.4.0.db"));
  const db = new DatabaseSync(path.join(dir, databaseFile));
  db.exec(sql);
  db.close();
  const store = Store.open(dir, now);
  try {
    return load(store, await Vault.unlock(fileSource(fixtureKey), store.do(currentDataKey)));
  } finally {
    store.close();
  }
}

test("everything the gateway needs is loaded: the registry, and each credential in the clear", async (t) => {
  const { change, secrets } = await loaded(t);
  assert.equal(change.reset, true);
  assert.ok(change.generation > 0);
  assert.deepEqual([change.upstreams.length, change.credentials.length, change.keys.length], [3, 3, 6]); // a fourth of each is deleted
  assert.deepEqual(new Set(secrets.map(([id]) => id)), new Set(change.credentials.map((c) => c.id)));
  for (const [id, secret] of secrets) {
    assert.match(Buffer.from(secret).toString(), /fixture/, id);
    assert.equal(secret.byteLength, secret.buffer.byteLength, "a secret shares its memory, so it can't be moved to the other thread");
  }
  const openai = change.upstreams.find((u) => u.profile === "openai")!;
  assert.deepEqual([openai.port, openai.tls, typeof openai.injectUsage, Array.isArray(openai.paths), typeof openai.auth.style], [443, true, "boolean", true, "string"]);
  for (const key of change.keys) for (const { hash } of key.secrets) assert.equal(hash.length, 32);
});

test("a rotated secret still authenticates in its grace, and is known as retired from then on", async (t) => {
  const { change } = await loaded(
    t,
    `DELETE FROM key_secrets WHERE key_id = (SELECT min(key_id) FROM virtual_keys);
     INSERT INTO key_secrets (key_id, secret_hash, state, created_at, valid_until, forget_at) SELECT min(key_id), zeroblob(32), 'retired', 100, 200, 5000 FROM virtual_keys;
     INSERT INTO key_secrets (key_id, secret_hash, state, created_at, valid_until, forget_at) SELECT min(key_id), randomblob(32), 'previous', 200, 900, NULL FROM virtual_keys;
     INSERT INTO key_secrets (key_id, secret_hash, state, created_at, valid_until, forget_at) SELECT min(key_id), randomblob(32), 'current', 300, NULL, NULL FROM virtual_keys;`,
  );
  const key = change.keys.toSorted((a, b) => (a.id < b.id ? -1 : 1))[0];
  assert.deepEqual(
    key.secrets.map((s) => s.validUntil),
    [0, 900],
  );
  assert.deepEqual(
    key.retired.map(({ replacedAt, from, until }) => ({ replacedAt, from, until })),
    [
      { replacedAt: 300, from: 900, until: 900 + 30 * day },
      { replacedAt: 200, from: 200, until: 5000 },
    ],
  );
});

test("a credential that does not decrypt stops the load, and says which", async (t) => {
  await assert.rejects(
    loaded(t, "UPDATE credentials SET ciphertext = randomblob(length(ciphertext)) WHERE id = (SELECT min(id) FROM credentials)"),
    /^Error: load secret (cr_\w+): credential \1: vault: ciphertext does not decrypt$/,
  );
});

test("live alert channels are opened at load, deleted ones are skipped, and a corrupt channel stops the load and wipes secrets", async (t) => {
  const dir = tempDir(t);
  write(dir, databaseFile, fixture("v0.4.0.db"));
  const store = Store.open(dir, now);
  t.after(() => store.close());
  const vault = await Vault.unlock(fileSource(fixtureKey), store.do(currentDataKey));
  const live = vault.seal("ch_live00000001", Buffer.from(`{"url":"https://hooks.slack.test/live"}`));
  const gone = vault.seal("ch_gone00000001", Buffer.from(`{"url":"https://hooks.slack.test/gone"}`));
  store.do((tx) => {
    tx.run(
      "insert live channel",
      `INSERT INTO alert_channels (id, name, kind, config_ciphertext, nonce, dek_id, display_host, min_severity, lifecycle_alerts, created_at, updated_at, generation)
        VALUES ('ch_live00000001', 'live', 'slack', ?, ?, ?, 'hooks.slack.test', 'medium', 1, ?, ?, 1)`,
      live.ciphertext, live.nonce, live.dataKeyId, now, now,
    );
    tx.run(
      "insert deleted channel",
      `INSERT INTO alert_channels (id, name, kind, config_ciphertext, nonce, dek_id, display_host, min_severity, lifecycle_alerts, created_at, updated_at, deleted_at, generation)
        VALUES ('ch_gone00000001', 'gone', 'slack', ?, ?, ?, 'hooks.slack.test', 'medium', 1, ?, ?, ?, 1)`,
      gone.ciphertext, gone.nonce, gone.dataKeyId, now, now, now,
    );
  });
  const first = load(store, vault);
  assert.deepEqual(first.channels.map(([id]) => id), ["ch_live00000001"]);
  assert.equal(Buffer.from(first.channels[0][1]).toString(), `{"url":"https://hooks.slack.test/live"}`);

  const opened: Uint8Array[] = [];
  const origOpen = vault.open.bind(vault);
  t.mock.method(vault, "open", (id: string, sealed: Parameters<typeof vault.open>[1]) => {
    const plain = origOpen(id, sealed);
    opened.push(plain);
    return plain;
  });
  store.do((tx) => tx.run("corrupt channel", `UPDATE alert_channels SET config_ciphertext = randomblob(length(config_ciphertext)) WHERE id = 'ch_live00000001'`));
  await assert.rejects(
    async () => load(store, vault),
    /^Error: load secret ch_live00000001: credential ch_live00000001: vault: ciphertext does not decrypt$/,
  );
  assert.ok(opened.length >= 3);
  for (const plain of opened) assert.ok(plain.every((byte) => byte === 0));
});
