import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test, type TestContext } from "node:test";
import { bench } from "../../testing/admin.ts";
import { fixture, fixtureKey, tempDir } from "../../testing/files.ts";
import { builtin } from "../pricing/builtin.ts";
import { staleAfter } from "../pricing/table.ts";
import { createDataKey, currentDataKey, sealedSecrets } from "../store/datakeys.ts";
import { Store } from "../store/store.ts";
import { encodeMasterKey, fileSource, newMasterKey, type KeySource } from "../vault/keysource.ts";
import { Vault } from "../vault/vault.ts";
import { addUpstream } from "./upstreams.ts";
import { createKey } from "./keys.ts";
import { setPriceOverride } from "./priceoverrides.ts";
import { checkSession, checkSetupToken, completeSetup, createSetupToken, SessionEnded, signIn } from "./browser-auth.ts";
import { makeBackup } from "../store/backup.ts";
import { Admin } from "./service.ts";
import { Secret } from "./schema.ts";
import { defaultSettings } from "./settings.ts";
import { normalize } from "../policy/policy.ts";
import { presets } from "../profiles/presets.ts";
import { rekeyMasterKey, restoreDatabase, systemStatus, updateGeoIP } from "./system.ts";

const owner = { actor: "owner", clientIP: "127.0.0.1" };
const operator = { actor: "operator", clientIP: "127.0.0.1" };

async function fileBench(t: TestContext, keySourceType = "file", opts: { keySource?: KeySource | null; keyFile?: string } = {}) {
  const dir = tempDir(t);
  const keyFile = opts.keyFile ?? path.join(dir, "master.key");
  const origBytes = opts.keyFile ? fs.readFileSync(keyFile) : encodeMasterKey(newMasterKey());
  if (!opts.keyFile) fs.writeFileSync(keyFile, origBytes, { mode: 0o600 });
  const now = { at: Date.UTC(2026, 11, 1, 10) };
  const store = Store.open(path.join(dir, "data"), now.at);
  t.after(() => store.close());
  const src = fileSource(keyFile);
  const { vault, wrapped } = await Vault.create(src, "dek_initial01");
  t.after(() => vault.close());
  store.do((tx) => createDataKey(tx, wrapped, now.at));
  let restored = 0;
  const admin = new Admin({
    store,
    vault,
    now: () => now.at,
    presets: presets(),
    settingDefaults: defaultSettings,
    normalizePolicy: normalize,
    proxyURL: () => "http://127.0.0.1:8080",
    dashboardURL: () => "http://kman.localhost:8081",
    dashboardServed: true,
    passwordCost: { passes: 1, memory: 64 },
    publish: async () => {},
    applyRestore: async () => {
      restored++;
    },
    buildInfo: { version: "v0.4.0", commit: "deadbeef", builtAt: "2026-12-01T00:00:00Z" },
    keySource: opts.keySource === null ? undefined : (opts.keySource ?? src),
    keySourceType,
    masterKeyFile: keyFile,
  });
  return { dir, keyFile, origBytes, store, vault, admin, now, restored: () => restored };
}

test("systemStatus reports runtime info, unpriced models cleared by override, and external key guidance", async (t) => {
  const b = await bench(t, {
    proxyURL: () => "http://127.0.0.1:8080",
    dashboardURL: () => "http://kman.localhost:8081",
    buildInfo: { version: "v0.4.0", commit: "deadbeef", builtAt: "2026-12-01T00:00:00Z" },
    demo: true,
    keySourceType: "file",
    masterKeyFile: path.join(tempDir(t), "master.key"),
    prices: () => ({ generatedAt: b.clock.now, staleAfterMs: staleAfter, models: builtin().all().map((m) => ({ preset: m.preset, model: m.model, mode: m.entry.mode, input_micro: BigInt(m.entry.input), output_micro: BigInt(m.entry.output), max_output: BigInt(m.entry.maxOutput), reviewed: m.entry.reviewed, context_window: BigInt(m.entry.contextWindow), long_context: [], service_tiers: [], per_minute_micro: 0n, per_text_input_micro: 0n, tool_fees: [] })) }),
    geoipStatus: () => ({ country: true, asn: true, country_path: "/c.mmdb", asn_path: "/a.mmdb", updated_at: b.clock.now - 48 * 3600_000, age_days: 0 }),
    update: () => ({ enabled: true, current: "v0.4.0", latest: "v0.4.1", available: true, url: "", error: "" }),
  });
  await addUpstream(b.admin, owner, { name: "openai", preset: "openai", credential: { name: "default", secret: new Secret("sk-test-secret-0123456789") } });
  const created = await createKey(b.admin, owner, { name: "app", upstream: "openai", credential: "", note: "", tags: [], policy: "" });
  b.store.do((tx) => {
    tx.run("event", "INSERT INTO events (ts, key_id, kind, operation, model, status, blocked_code) VALUES (?, ?, 'blocked', 'POST /v1/chat/completions', 'gpt-9-unpriced', 402, 'unknown_model_price')", b.clock.now - 1000, created.key.id);
  });
  const st = systemStatus(b.admin, owner);
  assert.deepEqual([st.version, st.demo, st.can_rekey_online, st.geoip.age_days, st.update.available], ["v0.4.0", true, true, 2, true]);
  assert.deepEqual(st.unpriced_models.map((m) => [m.model, m.upstream, m.refused, m.keys[0].name]), [["gpt-9-unpriced", "openai", 1, "app"]]);
  await setPriceOverride(b.admin, owner, { upstream: "", model: "gpt-9-unpriced", input_micro: 1000n, output_micro: 2000n, max_output: 1024n });
  assert.deepEqual(systemStatus(b.admin, owner).unpriced_models, []);

  for (const ks of ["env", "systemd-creds", "passphrase"]) {
    const ro = await bench(t, { keySourceType: ks });
    const s = systemStatus(ro.admin, owner);
    assert.equal(s.can_rekey_online, false);
    assert.ok(s.rekey_guidance.length > 0);
  }
});

test("updateGeoIP validates source URL and audits updates", async (t) => {
  let called = "";
  const b = await bench(t, {
    updateGeoIP: async (source) => {
      called = source;
      return { country: true, asn: true, country_path: "/c.mmdb", asn_path: "/a.mmdb", updated_at: b.clock.now - 24 * 3600_000, age_days: 0 };
    },
  });
  await assert.rejects(updateGeoIP(b.admin, operator, { source: "ftp://bad.example/db" }), /http or https URL/);
  await assert.rejects(updateGeoIP(b.admin, operator, { source: "http://user:pass@127.0.0.1:9999/free" }), /without credentials/);
  assert.equal(called, "");
  const got = await updateGeoIP(b.admin, operator, { source: "http://127.0.0.1:9999/free" });
  assert.deepEqual([called, got.country, got.asn, got.age_days], ["http://127.0.0.1:9999/free", true, true, 1]);
  assert.equal(b.audit().at(-1)?.action, "geoip.update");
});

test("restoreDatabase validates before swapping, ends all sessions, and reloads state", async (t) => {
  const f = await fileBench(t);
  const setup = await createSetupToken(f.admin, owner, "setup");
  const first = await completeSetup(f.admin, setup.token, "correct-horse-battery-staple", { userAgent: "curl/8", clientIP: "127.0.0.1" });
  await addUpstream(f.admin, operator, { name: "before", preset: "openai", credential: { name: "c1", secret: new Secret("sk-before-backup-0123456789") } });

  const stage = path.join(f.dir, "stage");
  fs.mkdirSync(stage);
  makeBackup(f.store.file, path.join(stage, "kman.db"));
  await addUpstream(f.admin, operator, { name: "after", preset: "anthropic", credential: { name: "c2", secret: new Secret("sk-after-backup-0123456789") } });
  const second = await signIn(f.admin, "correct-horse-battery-staple", false, { userAgent: "curl/8", clientIP: "127.0.0.1" });

  // Corrupt stage leaves sessions and DB intact.
  const corruptStage = path.join(f.dir, "corrupt");
  fs.mkdirSync(corruptStage);
  fs.writeFileSync(path.join(corruptStage, "kman.db"), "not a sqlite database");
  await assert.rejects(restoreDatabase(f.admin, operator, corruptStage), /invalid|not a database|prepare|open/i);
  assert.equal(checkSession(f.admin, [first.cookie], "127.0.0.1").session.id, first.session.id);

  // Wrong master key stage leaves sessions and DB intact.
  const wrongKeyFile = path.join(f.dir, "wrong.key");
  fs.writeFileSync(wrongKeyFile, encodeMasterKey(newMasterKey()), { mode: 0o600 });
  const wrongStore = Store.open(path.join(f.dir, "wrong-data"), f.now.at);
  t.after(() => wrongStore.close());
  const wrongCreated = await Vault.create(fileSource(wrongKeyFile), "dek_wrong01");
  t.after(() => wrongCreated.vault.close());
  wrongStore.do((tx) => createDataKey(tx, wrongCreated.wrapped, f.now.at));
  const wrongStage = path.join(f.dir, "wrong-stage");
  fs.mkdirSync(wrongStage);
  makeBackup(wrongStore.file, path.join(wrongStage, "kman.db"));
  await assert.rejects(restoreDatabase(f.admin, operator, wrongStage), /active master key does not open this backup/);
  assert.equal(checkSession(f.admin, [second.cookie], "127.0.0.1").session.id, second.session.id);

  const ended: string[] = [];
  f.admin.sessionEnds.watch(first.session.id, () => ended.push(first.session.id));
  f.admin.sessionEnds.watch(second.session.id, () => ended.push(second.session.id));
  const result = await restoreDatabase(f.admin, operator, stage);
  assert.equal(result.ok, true);
  assert.equal(result.needs_setup, false);
  assert.equal(result.revoked_sessions, 1); // only the pre-backup session existed in the backup
  assert.deepEqual(ended.sort(), [first.session.id, second.session.id].sort());
  assert.throws(() => checkSession(f.admin, [first.cookie], "127.0.0.1"), SessionEnded);
  assert.throws(() => checkSession(f.admin, [second.cookie], "127.0.0.1"), SessionEnded);
  assert.equal(f.restored(), 1);
  assert.deepEqual(f.store.do((tx) => tx.all<{ name: string }>("ups", "SELECT name FROM upstreams WHERE deleted_at IS NULL").map(({ name }) => name)), ["before"]);
});

test("restoreDatabase restores pre-v0.4.0 v0.3.1.db and handles passphrase DEK rules", async (t) => {
  const f = await fileBench(t, "file", { keyFile: fixtureKey });
  const v031Stage = path.join(f.dir, "v031");
  fs.mkdirSync(v031Stage);
  fs.writeFileSync(path.join(v031Stage, "kman.db"), fixture("v0.3.1.db"));
  const result = await restoreDatabase(f.admin, operator, v031Stage);
  assert.equal(result.needs_setup, true);
  assert.ok(result.setup_token.length > 0);
  const checked = checkSetupToken(f.admin, result.setup_token);
  assert.equal(checked.purpose, "setup");

  // Passphrase mode (no keySource): matching DEK clones vault; different DEK with same fingerprint conflicts; different fingerprint is invalid.
  const pp = await fileBench(t, "passphrase", { keySource: null });
  await addUpstream(pp.admin, operator, { name: "pp-up", preset: "openai", credential: { name: "c1", secret: new Secret("sk-pp-secret-0123456789") } });
  const sameStage = path.join(pp.dir, "pp-same");
  fs.mkdirSync(sameStage);
  makeBackup(pp.store.file, path.join(sameStage, "kman.db"));
  const okPP = await restoreDatabase(pp.admin, operator, sameStage);
  assert.equal(okPP.ok, true);

  const diffDekStore = Store.open(path.join(pp.dir, "pp-diff-dek"), pp.now.at);
  t.after(() => diffDekStore.close());
  const diffDek = await Vault.create(fileSource(pp.keyFile), "dek_different01");
  t.after(() => diffDek.vault.close());
  diffDekStore.do((tx) => createDataKey(tx, diffDek.wrapped, pp.now.at));
  const diffDekStage = path.join(pp.dir, "pp-diff-dek-stage");
  fs.mkdirSync(diffDekStage);
  makeBackup(diffDekStore.file, path.join(diffDekStage, "kman.db"));
  await assert.rejects(restoreDatabase(pp.admin, operator, diffDekStage), /different data key/);

  const otherKeyFile = path.join(pp.dir, "other.key");
  fs.writeFileSync(otherKeyFile, encodeMasterKey(newMasterKey()), { mode: 0o600 });
  const otherStore = Store.open(path.join(pp.dir, "pp-other"), pp.now.at);
  t.after(() => otherStore.close());
  const other = await Vault.create(fileSource(otherKeyFile), "dek_other01");
  t.after(() => other.vault.close());
  otherStore.do((tx) => createDataKey(tx, other.wrapped, pp.now.at));
  const otherStage = path.join(pp.dir, "pp-other-stage");
  fs.mkdirSync(otherStage);
  makeBackup(otherStore.file, path.join(otherStage, "kman.db"));
  await assert.rejects(restoreDatabase(pp.admin, operator, otherStage), /active master key does not open this backup/);
});

test("rekeyMasterKey rotates file and DEK, wipes old ciphertext, refuses external key sources, and rolls back on DB failure", async (t) => {
  const f = await fileBench(t);
  await addUpstream(f.admin, operator, { name: "openai", preset: "openai", credential: { name: "main", secret: new Secret("sk-rekey-cred-0123456789") } });
  const oldKey = f.store.do(currentDataKey);
  const oldSecret = f.store.do(sealedSecrets)[0];

  const ro = await fileBench(t, "env");
  await assert.rejects(rekeyMasterKey(ro.admin, operator), /KMAN_MASTER_KEY/);

  // DB failure after key file swap triggers keyFile.undo(), restoring the original master.key.
  f.store.do((tx) => tx.run("block", "CREATE TRIGGER fail_rekey BEFORE INSERT ON audit_log WHEN NEW.action = 'vault.rekey' BEGIN SELECT RAISE(ABORT, 'disk full'); END"));
  await assert.rejects(rekeyMasterKey(f.admin, operator), /disk full/);
  assert.deepEqual(fs.readFileSync(f.keyFile), Buffer.from(f.origBytes));
  assert.equal(f.store.do(currentDataKey).id, oldKey.id);
  assert.equal(f.vault.dataKeyId, oldKey.id);
  f.store.do((tx) => tx.run("unblock", "DROP TRIGGER fail_rekey"));

  const res = await rekeyMasterKey(f.admin, operator);
  assert.equal(res.ok, true);
  assert.equal(res.secrets, 1);
  assert.notEqual(res.data_key_id, oldKey.id);
  assert.notEqual(res.kek_fingerprint, oldKey.fingerprint);
  assert.equal(f.vault.dataKeyId, res.data_key_id);
  assert.notDeepEqual(fs.readFileSync(f.keyFile), Buffer.from(f.origBytes));

  const dataDir = path.dirname(f.store.file);
  for (const name of fs.readdirSync(dataDir)) {
    const bytes = fs.readFileSync(path.join(dataDir, name));
    assert.ok(!bytes.includes(oldKey.wrapped), `${name} still holds old wrapped DEK`);
    assert.ok(!bytes.includes(oldSecret.ciphertext), `${name} still holds old ciphertext`);
  }
});

test("restoreDatabase rejects backups with malformed settings or configuration before touching live state", async (t) => {
  const f = await fileBench(t);
  const setup = await createSetupToken(f.admin, owner, "setup");
  const session = await completeSetup(f.admin, setup.token, "correct-horse-battery-staple", { userAgent: "curl/8", clientIP: "127.0.0.1" });
  await addUpstream(f.admin, operator, { name: "live-up", preset: "openai", credential: { name: "c1", secret: new Secret("sk-live-secret-0123456789") } });

  const stage = path.join(f.dir, "bad-config-stage");
  fs.mkdirSync(stage);
  const stagedFile = path.join(stage, "kman.db");
  makeBackup(f.store.file, stagedFile);
  const { DatabaseSync } = await import("node:sqlite");
  const db = new DatabaseSync(stagedFile);
  db.exec("INSERT INTO settings (key, value_json, updated_at, generation) VALUES ('trusted_proxies', '{not json', 1, 1)");
  db.close();

  await assert.rejects(restoreDatabase(f.admin, operator, stage), /invalid configuration/);
  assert.equal(f.restored(), 0);
  assert.equal(checkSession(f.admin, [session.cookie], "127.0.0.1").session.id, session.session.id);
  assert.deepEqual(f.store.do((tx) => tx.all<{ name: string }>("ups", "SELECT name FROM upstreams WHERE deleted_at IS NULL").map(({ name }) => name)), ["live-up"]);
});
