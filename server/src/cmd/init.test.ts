// Setting kman up with a master key of its own. run/serve.test.ts has the keys that come from outside.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test, type TestContext } from "node:test";
import { tempDir } from "../../testing/files.ts";
import { cleanEnv, exe, inOurWords, run, Serving } from "../../testing/kman.ts";
import { passphraseSource } from "../vault/passphrase.ts";
import { initialize } from "./init.ts";

const go = process.env["KMAN_GO_BIN"];
const windows = process.platform === "win32";
const bytes = (text: string): Uint8Array => new TextEncoder().encode(text);

function newInstall(t: TestContext) {
  const dir = tempDir(t);
  const [config, data] = [path.join(dir, "config"), path.join(dir, "data")];
  const env: Record<string, string> = { HOME: dir, KMAN_DATA_DIR: data, KMAN_PROXY_LISTEN: "127.0.0.1:0", KMAN_ADMIN_LISTEN: "127.0.0.1:0" };
  const sys = { env, stdout: process.stdout, stderr: process.stderr, now: () => Date.UTC(2026, 11, 26) };
  return { dir, config, data, env, sys };
}

test("a passphrase seals a new master key, which it unseals again", async (t) => {
  const { config, data, sys } = newInstall(t);
  const [asked, typed]: [string[], Uint8Array[]] = [[], []];
  await initialize(config, sys, {
    passphrase: (prompt) => {
      asked.push(prompt);
      typed.push(bytes("pässword one"));
      return Promise.resolve(typed.at(-1)!);
    },
  });
  assert.deepEqual(asked, ["Passphrase for the master key: ", "The same passphrase again: "]);
  assert.ok(typed.every((p) => p.every((b) => b === 0)), "the passphrase is still in memory");
  assert.deepEqual([fs.readdirSync(config).sort(), fs.existsSync(path.join(data, "kman.db"))], [["kman.yaml", "master.key.sealed"], true]);
  const sealed = path.join(config, "master.key.sealed");
  assert.match(fs.readFileSync(path.join(config, "kman.yaml"), "utf8"), /^key_source: passphrase$/m);
  if (!windows) assert.equal(fs.statSync(sealed).mode & 0o777, 0o600);
  assert.equal((await passphraseSource(sealed, () => Promise.resolve(bytes("pässword one"))).masterKey()).length, 32);
  await assert.rejects(async () => passphraseSource(sealed, () => Promise.resolve(bytes("password one"))).masterKey(), /the passphrase does not unseal the master key/);
});

test("passphrases that differ, or none, set nothing up", async (t) => {
  for (const [typed, says] of [[["one", "two"], "the two passphrases differ"], [[""], "the passphrase is empty"]] as const) {
    const { dir, config, sys } = newInstall(t);
    const given = typed.map(bytes);
    let asked = 0;
    await assert.rejects(initialize(config, sys, { passphrase: () => Promise.resolve(given[asked++]) }), { message: says });
    assert.deepEqual(fs.readdirSync(dir), []);
    assert.ok(given.every((p) => p.every((b) => b === 0)), "a passphrase is still in memory");
  }
});

test("a kman killed during its first start says what is in the way, as the Go build does", async (t) => {
  // Each is what is on disk between two steps of the setup: the key, then the database, then kman.yaml.
  const cuts: [string, string[], RegExp][] = [
    ["once the key was written", ["kman.db", "kman.db-wal", "kman.db-shm", "kman.yaml"], /master\.key: file exists\n$/i],
    ["before kman.yaml was written", ["kman.yaml"], /already holds a kman database: init never overwrites one\n$/],
  ];
  for (const [name, missing, says] of cuts) {
    const { config, data, env } = newInstall(t);
    const kman = new Serving(t, ["--no-open", "--config-dir", config], { ...env, PATH: "" });
    await kman.logged(/msg="kman is running"/);
    await kman.stop();
    for (const file of missing) for (const dir of [config, data]) fs.rmSync(path.join(dir, file), { force: true });
    const [left, key] = [fs.readdirSync(config), fs.readFileSync(path.join(config, "master.key"))];
    for (const file of [exe, ...(go ? [go] : [])]) {
      const { code, stderr } = await run(file, ["--no-open", "--config-dir", config], { env: cleanEnv({ ...env, PATH: "" }) });
      assert.equal(code, 1, name);
      assert.match(inOurWords(stderr), says, `${name}: ${file}`);
      assert.deepEqual([fs.readdirSync(config), fs.readFileSync(path.join(config, "master.key"))], [left, key], "it touched what was there");
    }
  }
});
