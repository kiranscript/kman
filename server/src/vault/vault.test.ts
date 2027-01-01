import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { fixtureKey, tempDir, write } from "../../testing/files.ts";
import { Credentials } from "./credentials.ts";
import { encodeMasterKey, envSource, fileSource, newMasterKey, systemdSource, type KeySource } from "./keysource.ts";
import { passphraseSource } from "./passphrase.ts";
import { Vault } from "./vault.ts";

const text = (s: string) => new TextEncoder().encode(s);
const read = (b: Uint8Array | undefined) => Buffer.from(b!).toString();

// A source that gives a copy of mk, and keeps what it gave.
function source(mk: Uint8Array): KeySource & { given: Uint8Array[] } {
  const given: Uint8Array[] = [];
  return {
    name: "the test",
    given,
    masterKey() {
      given.push(mk.slice());
      return given.at(-1)!;
    },
  };
}

test("a secret sealed at the start opens after an unlock, and the master key is wiped each time", async () => {
  const from = source(newMasterKey());
  const { vault, wrapped } = await Vault.create(from, "dek_1");
  const sealed = vault.seal("cr_1", text("sk-one"));
  vault.close();
  const again = await Vault.unlock(from, wrapped);
  assert.equal(read(again.open("cr_1", sealed)), "sk-one");
  assert.equal(from.given.length, 2);
  for (const mk of from.given) assert.ok(mk.every((b) => b === 0), "the master key is still in memory");
  again.close();
  assert.throws(() => again.open("cr_1", sealed), /vault: closed/);
});

test("another master key, or another data key id, does not unlock", async () => {
  const from = source(newMasterKey());
  const { wrapped } = await Vault.create(from, "dek_1");
  const refused = { message: "unlock with the master key from the test: vault: the master key does not unwrap the data key" };
  await assert.rejects(Vault.unlock(source(newMasterKey()), wrapped), refused);
  await assert.rejects(Vault.unlock(from, { ...wrapped, id: "dek_2" }), refused);
  await assert.rejects(Vault.unlock(from, { ...wrapped, nonce: wrapped.nonce.slice(1) }), refused);
  await assert.rejects(Vault.unlock(from, { ...wrapped, fingerprint: "" }), refused);
  await assert.rejects(Vault.unlock({ name: "a short key", masterKey: () => new Uint8Array(16) }, wrapped), /16 bytes, want 32/);
});

test("a secret that was moved, changed or sealed under another data key is refused", async () => {
  const { vault } = await Vault.create(source(newMasterKey()), "dek_1");
  const sealed = vault.seal("cr_1", text("sk-one"));
  const broken = /ciphertext does not decrypt/;
  assert.throws(() => vault.open("cr_2", sealed), broken);
  for (let i = 0; i < sealed.ciphertext.length; i++) {
    assert.throws(() => vault.open("cr_1", { ...sealed, ciphertext: sealed.ciphertext.map((b, at) => (at === i ? b ^ 1 : b)) }), broken);
  }
  for (const nonce of [new Uint8Array(0), sealed.nonce.slice(1), new Uint8Array(16)]) assert.throws(() => vault.open("cr_1", { ...sealed, nonce }), broken);
  assert.throws(() => vault.open("cr_1", { ...sealed, ciphertext: new Uint8Array(3) }), broken);
  assert.throws(() => vault.open("cr_1", { ...sealed, dataKeyId: "dek_2" }), /names data key "dek_2", this vault holds "dek_1"/);
});

test("the file and systemd sources read a key file, and name it and never its content when they can't", (t) => {
  const dir = tempDir(t);
  const mk = newMasterKey();
  const file = write(dir, "master.key", encodeMasterKey(mk));
  assert.deepEqual(fileSource(file).masterKey(), mk);
  assert.deepEqual(systemdSource({ CREDENTIALS_DIRECTORY: dir }).masterKey(), mk);
  assert.throws(() => systemdSource({}).masterKey(), /\$CREDENTIALS_DIRECTORY is not set: run kman as a systemd service with LoadCredentialEncrypted=master\.key:/);
  assert.throws(() => fileSource(path.join(dir, "none")).masterKey(), { code: "ENOENT" });
  const encoded = Buffer.from(encodeMasterKey(mk)).toString().trim();
  for (const good of [` ${encoded}\r\n\n`, `${encoded.slice(0, 20)}\n${encoded.slice(20)}`]) assert.deepEqual(fileSource(write(dir, "good", good)).masterKey(), mk);
  for (const bad of ["", "hunter2", encoded.slice(1), `${encoded}A`, encoded.replace("=", ""), `${encoded}=`, `${encoded.slice(0, 5)} ${encoded.slice(5)}`, encoded.replace(/^./, "-")]) {
    const file = write(dir, "bad", bad);
    assert.throws(() => fileSource(file).masterKey(), { message: `${file}: it does not hold a master key: want one line of base64 from kman keygen` });
  }
});

test("the environment source warns on every read", () => {
  const mk = newMasterKey();
  const warned: string[] = [];
  const from = envSource({ KMAN_MASTER_KEY: Buffer.from(encodeMasterKey(mk)).toString() }, (line) => warned.push(line));
  assert.deepEqual([from.masterKey(), from.masterKey()], [mk, mk]);
  assert.equal(warned.length, 2);
  assert.match(warned[0], /^kman: warning: the master key comes from \$KMAN_MASTER_KEY,.*\n$/);
  assert.throws(() => envSource({}, () => {}).masterKey(), { message: "$KMAN_MASTER_KEY is not set" });
  assert.throws(() => envSource({ KMAN_MASTER_KEY: "hunter2" }, () => {}).masterKey(), { message: "$KMAN_MASTER_KEY: it does not hold a master key: want one line of base64 from kman keygen" });
});

// sealed.key holds the fixtures' master key, sealed by Go's kman.
const sealed = path.join(import.meta.dirname, "testdata", "sealed.key");

test("a passphrase unseals the key file that Go's kman sealed, and is wiped", async () => {
  const typed: Uint8Array[] = [];
  const answer = (passphrase: string) => () => {
    typed.push(text(passphrase));
    return Promise.resolve(typed.at(-1)!);
  };
  assert.deepEqual(await passphraseSource(sealed, answer("pässword one")).masterKey(), fileSource(fixtureKey).masterKey());
  await assert.rejects(async () => passphraseSource(sealed, answer("password one")).masterKey(), { message: `${sealed}: vault: the passphrase does not unseal the master key` });
  for (const passphrase of typed) assert.ok(passphrase.every((b) => b === 0), "the passphrase is still in memory");
  await assert.rejects(async () => passphraseSource(sealed, answer("")).masterKey(), { message: "the passphrase is empty" });
  await assert.rejects(async () => passphraseSource(sealed, () => Promise.reject(new Error("EOF"))).masterKey(), { message: "read the passphrase: EOF" });
});

test("a damaged sealed key file is refused before the prompt, and a changed parameter makes no other key", async (t) => {
  const dir = tempDir(t);
  const good = JSON.parse(fs.readFileSync(sealed, "utf8")) as Record<string, unknown>;
  const refusal = async (change: Record<string, unknown> | string) => {
    const file = write(dir, "sealed", typeof change === "string" ? change : JSON.stringify({ ...good, ...change }));
    let asked = false;
    const from = passphraseSource(file, () => {
      asked = true;
      return Promise.resolve(text("pässword one"));
    });
    const message = await Promise.resolve(from.masterKey()).then(
      () => "",
      (err: Error) => err.message.replace(`${file}: `, ""),
    );
    return { asked, message };
  };
  const cases: [Record<string, unknown> | string, string][] = [
    ["not JSON", "it is not a passphrase-sealed key file"],
    [{ time: "3" }, "it is not a passphrase-sealed key file"],
    [{ format: "pgp" }, 'it is not a passphrase-sealed key file (format "pgp")'],
    [{ version: 2 }, 'it is version 2 with KDF "argon2id"; this kman reads version 1 with argon2id'],
    [{ kdf: "scrypt" }, 'it is version 1 with KDF "scrypt"; this kman reads version 1 with argon2id'],
    [{ memory_kib: 5 << 20 }, "its Argon2id parameters are out of range"],
    [{ time: 0 }, "its Argon2id parameters are out of range"],
    [{ salt: "AAAA" }, "its Argon2id parameters are out of range"],
  ];
  for (const [change, message] of cases) assert.deepEqual(await refusal(change), { asked: false, message });
  for (const change of [{ time: 2 }, { memory_kib: 32768 }]) assert.deepEqual(await refusal(change), { asked: true, message: "vault: the passphrase does not unseal the master key" });
});

test("a credential's bytes are wiped when it is replaced, deleted and closed", () => {
  const live = new Credentials();
  const [first, second, other] = [text("one"), text("two"), text("three")];
  live.put("a", first);
  live.put("b", other);
  live.put("a", second);
  assert.equal(read(live.get("a")), "two");
  assert.ok(first.every((b) => b === 0));
  live.delete("b");
  assert.ok(other.every((b) => b === 0));
  assert.deepEqual([live.get("b"), live.ids(), live.open], [undefined, ["a"], true]);
  live.close();
  assert.ok(second.every((b) => b === 0));
  assert.deepEqual([live.get("a"), live.open], [undefined, false]);
});

test("clone copies the data key independently, and become replaces and closes the other", async () => {
  const { vault } = await Vault.create(source(newMasterKey()), "dek_1");
  const { vault: next } = await Vault.create(source(newMasterKey()), "dek_2");
  const sealed1 = vault.seal("cr_1", text("sk-one"));
  const sealed2 = next.seal("cr_2", text("sk-two"));
  const copy = vault.clone();
  copy.close();
  assert.throws(() => copy.open("cr_1", sealed1), /vault: closed/);
  assert.equal(read(vault.open("cr_1", sealed1)), "sk-one");
  vault.become(next);
  assert.equal(vault.dataKeyId, "dek_2");
  assert.equal(read(vault.open("cr_2", sealed2)), "sk-two");
  assert.throws(() => vault.open("cr_1", sealed1), /names data key "dek_1", this vault holds "dek_2"/);
  assert.throws(() => next.open("cr_2", sealed2), /vault: closed/);
  vault.close();
});
