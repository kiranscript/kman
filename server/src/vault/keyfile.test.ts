import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test, type TestContext } from "node:test";
import { tempDir } from "../../testing/files.ts";
import { replaceKeyFile, unlockKeyFile } from "./keyfile.ts";
import { encodeMasterKey, fileSource, newMasterKey } from "./keysource.ts";
import { Vault } from "./vault.ts";

async function keyFile(t: TestContext) {
  const file = path.join(tempDir(t), "master.key");
  const [old, next] = [encodeMasterKey(newMasterKey()), encodeMasterKey(newMasterKey())];
  fs.writeFileSync(file, old, { mode: 0o600 });
  const { wrapped } = await Vault.create(fileSource(file), "dek_1");
  return { file, old, next, wrapped, there: () => fs.readdirSync(path.dirname(file)), content: () => new Uint8Array(fs.readFileSync(file)) };
}

test("a new key takes the place of the one in its file, which comes back until the new one is kept", async (t) => {
  const { file, old, next, there, content } = await keyFile(t);
  const undone = replaceKeyFile(file, next);
  assert.deepEqual([content(), there()], [next, ["master.key", "master.key.before-rekey"]]);
  if (process.platform !== "win32") for (const name of there()) assert.equal(fs.statSync(path.join(path.dirname(file), name)).mode & 0o777, 0o600);
  undone.undo();
  assert.deepEqual([content(), there()], [old, ["master.key"]]);
  replaceKeyFile(file, next).keep();
  assert.deepEqual([content(), there()], [next, ["master.key"]]);
});

test("a key file that can't be replaced stays as it is, and nothing is left beside it", { skip: process.platform === "win32" && "a directory there can be written to" }, async (t) => {
  const { file, old, next, there, content } = await keyFile(t);
  fs.mkdirSync(`${file}.new`); // stands in for whatever can go wrong with the new file
  fs.writeFileSync(path.join(`${file}.new`, "x"), "");
  assert.throws(() => replaceKeyFile(file, next));
  assert.deepEqual([content(), there()], [old, ["master.key", "master.key.new"]]);
});

test("after a rekey that was cut off, kman unlocks with whichever key its database is under, and has that in the key file", async (t) => {
  for (const [state, dataKey] of [
    [(file: string) => fs.writeFileSync(`${file}.before-rekey`, "half a k"), "old"],
    [(file: string, next: Uint8Array) => fs.writeFileSync(`${file}.new`, next), "old"],
    [(file: string, next: Uint8Array) => void replaceKeyFile(file, next), "old"], // the database did not get to it
    [(file: string, next: Uint8Array) => void replaceKeyFile(file, next), "new"],
  ] as const) {
    const { file, old, next, wrapped, there, content } = await keyFile(t);
    const logged: string[] = [];
    state(file, next);
    const under = dataKey === "old" ? wrapped : (await Vault.create(fileSource(file), "dek_2")).wrapped;
    const vault = await unlockKeyFile(file, under, (message) => logged.push(message));
    assert.equal(vault.dataKeyId, under.id);
    assert.deepEqual(content(), dataKey === "old" ? old : next);
    assert.ok(!there().includes("master.key.before-rekey"));
  }
});

test("a key that opens nothing is refused as ever, and the kept one stays", async (t) => {
  const { file, next, wrapped, there } = await keyFile(t);
  fs.writeFileSync(file, next);
  await assert.rejects(unlockKeyFile(file, wrapped, assert.fail), /does not unwrap the data key$/);
  fs.writeFileSync(`${file}.before-rekey`, next);
  await assert.rejects(unlockKeyFile(file, wrapped, assert.fail), /does not unwrap the data key$/);
  assert.deepEqual(there(), ["master.key", "master.key.before-rekey"]);
});

test("a vault goes on with the data key of another", async (t) => {
  const { file } = await keyFile(t);
  const [{ vault }, { vault: other }] = [await Vault.create(fileSource(file), "dek_1"), await Vault.create(fileSource(file), "dek_2")];
  const [was, is] = [vault.seal("cr_1", Buffer.from("secret")), other.seal("cr_1", Buffer.from("secret"))];
  vault.become(other);
  assert.equal(vault.dataKeyId, "dek_2");
  assert.equal(Buffer.from(vault.open("cr_1", is)).toString(), "secret");
  assert.throws(() => vault.open("cr_1", was), /sealed under another data key/);
  assert.throws(() => other.open("cr_1", is), /closed/);
});
